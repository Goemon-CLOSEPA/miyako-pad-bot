const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const create = 'a'.repeat(43), cancel = 'b'.repeat(43);
function app({ orderError=false, valid=true, owner=null, lookupError=false, saveError=false, secrets={FLOW_CREATE_SECRET:create,FLOW_CANCEL_SECRET:cancel} }={}) {
  const actions = [];
  const callbacks = {};
  const orig = { valid, owner };
  const member = { user:{tag:'fixture'}, roles: {
    add: async () => actions.push('grant'),
    remove: async () => actions.push('revoke'),
  }};
  const guild = { members: { fetch: async () => member } };
  class Client {
    guilds = { cache: { get: () => guild } };
    once() {}
    on(event, callback) { callbacks[event] = callback; }
  }
  const express = () => ({
    use(){}, listen(){}, get(){},
    post(route, callback){callbacks[route]=callback;},
  });
  express.json = () => {};
  const db = { from(table) {
    let deleting = false;
    const persist = async row => {
      actions.push('save:'+table);
      if (saveError) return {error:{message:'fixture'}};
      if (table==='links') orig.owner = row.discord_id;
      return {error:null};
    };
    return {
      select(){return this;},
      eq(key,value){assert.equal(value,'fixture'); if(deleting) actions.push('delete:'+table);return this;},
      async single(){
        if(table==='valid_orders')return {error:orderError,data:orig.valid?{order_id:'fixture'}:null};
        if(lookupError)return {data:null,error:{message:'offline'}};
        return {data:orig.owner?{discord_id:orig.owner}:null};
      },
      maybeSingle(){return this.single();},
      delete(){deleting=true;return this;}, insert:persist, upsert:row=>{assert.notEqual(table,'links');return persist(row);},
    };
  }};
  const mocks = {
    express, dotenv:{config(){}},
    'discord.js':{Client,GatewayIntentBits:{},Events:{InteractionCreate:'command'}},
    '@supabase/supabase-js':{createClient:()=>db},
  };
  vm.runInNewContext(fs.readFileSync(__dirname+'/server.js','utf8'),{
    Buffer,
    require(name){if(name==='node:crypto')return require(name);assert.ok(Object.hasOwn(mocks,name));return mocks[name];},
    process:{env:{...secrets,SUPABASE_URL:'fixture',SUPABASE_KEY:'fixture',ROLE_ID:'fixture',GUILD_ID:'fixture'}},
    console:{log(){},error(){},warn(){}},
  },{timeout:2000});
  const link = () => callbacks.command({
    isChatInputCommand:()=>true,commandName:'link',user:{id:'local'},guild,
    options:{getString:()=> ' ＃fixture '},
    reply:async message=>{assert.equal(message.ephemeral,true); actions.push('private');},
  });
  const webhook = (name, header='Bearer '+(name==='appstle'?cancel:create), expected=200) =>
    callbacks['/webhook/'+name]({get(key){assert.equal(key,'Authorization');return header||undefined;},body:{order_id:'test/#fixture'}},
    {status(code){assert.equal(code,expected);actions.push('status:'+code);return {send(){}};}});
  return {actions,link,webhook};
}
for(const [title,fixture,expected] of [
 ['購入確認後に権限付与',{},['save:links','grant','private']],
 ['注文の確認失敗時は付与しない',{orderError:true},['private']],
 ['不明な注文は拒否',{valid:false},['private']],
 ['他の利用者の注文は変更しない',{owner:'other'},['private']],
 ['保存失敗時は権限を付与しない',{saveError:true},['save:links','private']],
 ['照合エラーでは紐付けを変更しない',{lookupError:true},['private']],
 ['本人の再実行は既存の紐付けを保持',{owner:'local'},['grant','private']],
]){
  test(title,async()=>{const a=app(fixture);await a.link();assert.deepEqual(a.actions,expected);});
}
test('登録イベント',async()=>{const a=app();await a.webhook('appstle-create');assert.deepEqual(a.actions,['status:200','save:valid_orders']);});
test('解除時はロール解除後に記録を整理',async()=>{const a=app({owner:'local'});await a.webhook('appstle');assert.deepEqual(a.actions,['status:200','revoke','delete:links','delete:valid_orders']);});
for(const route of ['appstle','appstle-create']){
 for(const [label,header,secrets,status] of [
  ['欠落','',undefined,401],
  ['不一致','Bearer '+'c'.repeat(43),undefined,401],
  ['用途違い','Bearer '+(route==='appstle'?create:cancel),undefined,401],
  ['未設定',undefined,{},503],
  ['共用禁止',undefined,{FLOW_CREATE_SECRET:create,FLOW_CANCEL_SECRET:create},503],
 ]){
  test(route+' '+label+' は変更なし',async()=>{
   const a=app({owner:'local',secrets});await a.webhook(route,header,status);
   assert.deepEqual(a.actions,['status:'+status]);
  });
 }
}
