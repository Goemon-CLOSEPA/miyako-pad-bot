require('dotenv').config();
const express = require('express');
const { Client, GatewayIntentBits, Events } = require('discord.js');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const { timingSafeEqual } = require('node:crypto');

// The two Flow actions have separate bearer credentials. Never log headers.
function flowAuthorized(req, res, action) {
    const create = process.env.FLOW_CREATE_SECRET;
    const cancel = process.env.FLOW_CANCEL_SECRET;
    const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(s);
    if (!valid(create) || !valid(cancel) || create === cancel) {
        res.status(503).send('Unavailable');
        return false;
    }
    const expected = Buffer.from('Bearer ' + (action === 'create' ? create : cancel));
    const provided = Buffer.from(req.get('Authorization') || '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        res.status(401).send('Unauthorized');
        return false;
    }
    return true;
}
const PORT = process.env.PORT || 3000;

const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN ? process.env.DISCORD_BOT_TOKEN.trim() : null;
const GUILD_ID = process.env.GUILD_ID ? process.env.GUILD_ID.trim() : null;
const ROLE_ID = process.env.ROLE_ID ? process.env.ROLE_ID.trim() : null;
const SUPABASE_URL = process.env.SUPABASE_URL ? process.env.SUPABASE_URL.trim() : null;
const SUPABASE_KEY = process.env.SUPABASE_KEY ? process.env.SUPABASE_KEY.trim() : null;

if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.error('❌ エラー: .env に SUPABASE_URL または SUPABASE_KEY がありません。');
    process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

client.once('ready', () => {
    console.log('🤖 Discord Bot is ready!');
});

client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'link') {
        let rawInput = interaction.options.getString('order_id');
        // 入力された文字から「#」や空白を消す
        const orderId = rawInput.replace(/[#＃]/g, '').trim();
        const discordId = interaction.user.id;

        try {
            // 🛡️ 鉄壁チェック1：ホワイトリスト（valid_orders）に存在するか確認
            const { data: validOrder, error: orderError } = await supabase
                .from('valid_orders')
                .select('order_id')
                .eq('order_id', orderId)
                .maybeSingle();

            if (orderError) throw new Error('Order lookup failed');
            if (!validOrder) {
                console.log('未登録の注文を拒否');
                return interaction.reply({ content: `❌ 無効なサブスクIDです。購入履歴が確認できないか、入力が間違っています。`, ephemeral: true });
            }

            // 🛡️ 鉄壁チェック2：既に他の人が使っていないか確認
            const { data: existingLink, error: lookupError } = await supabase
                .from('links')
                .select('discord_id')
                .eq('order_id', orderId)
                .maybeSingle();
            if (lookupError) throw new Error('Link lookup failed');

            if (existingLink && existingLink.discord_id !== discordId) {
                console.log('別アカウントへの紐付けを拒否');
                return interaction.reply({ content: `❌ このサブスクIDは、既に別のDiscordアカウントに紐付けられています。`, ephemeral: true });
            }

            // チェック通過！保存してロール付与
            // 同時申請時に既存の紐付けを上書きしない。本人の再実行ではロール付与だけを再試行する。
            if (!existingLink) {
                const { error: dbError } = await supabase
                    .from('links')
                    .insert({ order_id: orderId, discord_id: discordId });
                if (dbError) throw new Error('Link insert failed');
            }

            const member = await interaction.guild.members.fetch(discordId);
            await member.roles.add(ROLE_ID);
            
            console.log('紐付け確認・ロール付与完了');
            await interaction.reply({ content: `✅ サブスクID **${orderId}** を照合し、「サブスク」ロールを付与しました！`, ephemeral: true });
        } catch (error) {
            console.error('紐付けまたはロール付与に失敗');
            await interaction.reply({ content: `❌ 処理に失敗しました。管理者に連絡してください。`, ephemeral: true });
        }
    }
});

app.use(express.json());

// ▼ 新規追加：UptimeRobotに対する「起きてるよ！」の返事 ▼
app.get('/', (req, res) => {
    res.status(200).send('Bot is awake and running!');
});

// ▼ 既存：「購入された時」の通知を受け取る窓口 ▼
app.post('/webhook/appstle-create', async (req, res) => {
    if (!flowAuthorized(req, res, 'create')) return;
    res.status(200).send('Webhook Received');
    const rawOrderId = req.body.order_id;
    if (!rawOrderId) return;

    // 長いURL（gid://...）で来ても、最後の数字だけを綺麗に抜き取る
    const orderId = String(rawOrderId).split('/').pop().replace(/[#＃]/g, '').trim();

    // ホワイトリスト（valid_orders）にIDを追加
    const { error } = await supabase.from('valid_orders').upsert({ order_id: orderId }, { onConflict: 'order_id' });
    
    if (error) {
        console.error('購入記録の登録に失敗');
    } else {
        console.log('購入記録を登録');
    }
});

// ▼ 既存：「解約された時」の通知を受け取る窓口 ▼
app.post('/webhook/appstle', async (req, res) => {
    if (!flowAuthorized(req, res, 'cancel')) return;
    res.status(200).send('Webhook Received');
    console.log('解除イベントを受信');
    
    const rawOrderId = req.body.order_id; 
    if (!rawOrderId) return;

    // 長いURL（gid://...）で来ても、最後の数字だけを綺麗に抜き取る
    const orderId = String(rawOrderId).split('/').pop().replace(/[#＃]/g, '').trim();

    try {
        const { data } = await supabase.from('links').select('discord_id').eq('order_id', orderId).single();

        if (data) {
            const discordId = data.discord_id;
            const guild = client.guilds.cache.get(GUILD_ID) || await client.guilds.fetch(GUILD_ID).catch(() => null);
            
            if (guild) {
                const member = await guild.members.fetch(discordId).catch(() => null);
                if (member) {
                    await member.roles.remove(ROLE_ID);
                    console.log('ロールを解除');
                }
            }
            // 紐付けデータ（links）から削除
            await supabase.from('links').delete().eq('order_id', orderId);
        }

        // 🛡️ ホワイトリスト（valid_orders）からも完全に削除する
        await supabase.from('valid_orders').delete().eq('order_id', orderId);
        console.log('解除イベントのDB処理を終了');

    } catch (error) {
        console.error('❌ 解除処理に失敗');
    }
});

// 起動
app.listen(PORT, () => {
    console.log(`🚀 Web Server is running on http://localhost:${PORT}`);
    if (DISCORD_BOT_TOKEN) {
        client.login(DISCORD_BOT_TOKEN).catch(err => console.error('❌ Login Error'));
    }
});
