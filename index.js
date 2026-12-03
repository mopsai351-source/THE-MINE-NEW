const ORES = [
  { name: "Камень", rarity: "Обычная", chance: 50 },
  { name: "Уголь", rarity: "Обычная", chance: 25 },
  { name: "Железо", rarity: "Необычная", chance: 15 },
  { name: "Золото", rarity: "Редкая", chance: 8 },
  { name: "Алмаз", rarity: "Легендарная", chance: 2 }
];

async function telegram(method, data, env) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  return response.json();
}

async function sendMessage(chatId, text, env) {
  return telegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML"
  }, env);
}

async function registerPlayer(user, env) {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO players (user_id, username)
    VALUES (?, ?)
  `).bind(user.id, user.username || null).run();

  await env.DB.prepare(`
    UPDATE players SET username = ? WHERE user_id = ?
  `).bind(user.username || null, user.id).run();
}

async function mine(chatId, user, env) {
  await registerPlayer(user, env);

  const random = Math.random() * 100;
  let total = 0;
  let selected = ORES[0];

  for (const ore of ORES) {
    total += ore.chance;

    if (random < total) {
      selected = ore;
      break;
    }
  }

  await env.DB.prepare(`
    INSERT INTO inventory (user_id, item_name, rarity, quantity)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(user_id, item_name)
    DO UPDATE SET quantity = quantity + 1
  `).bind(user.id, selected.name, selected.rarity).run();

  await sendMessage(
    chatId,
    `⛏️ Ты отправился в шахту!\n\n` +
    `📦 Найдено: <b>${selected.name}</b>\n` +
    `💎 Редкость: ${selected.rarity}`,
    env
  );
}

async function inventory(chatId, user, env) {
  await registerPlayer(user, env);

  const result = await env.DB.prepare(`
    SELECT item_name, rarity, quantity
    FROM inventory
    WHERE user_id = ?
    ORDER BY quantity DESC
  `).bind(user.id).all();

  if (!result.results.length) {
    return sendMessage(chatId, "🎒 Твой инвентарь пока пуст.");
  }

  let text = "🎒 <b>ТВОЙ ИНВЕНТАРЬ</b>\n\n";

  for (const item of result.results) {
    text += `• ${item.item_name} — ${item.quantity} шт. (${item.rarity})\n`;
  }

  return sendMessage(chatId, text, env);
}

async function handleUpdate(update, env) {
  const message = update.message;

  if (!message || !message.text || !message.from) return;

  const chatId = message.chat.id;
  const user = message.from;
  const command = message.text.trim().split(/\s+/)[0].split("@")[0];

  if (command === "/start") {
    await registerPlayer(user, env);

    return sendMessage(
      chatId,
      "⛏️ <b>Добро пожаловать в THE MINE!</b>\n\n" +
      "Здесь ты можешь добывать руды и собирать коллекцию.\n\n" +
      "/mine — добывать руду\n" +
      "/inventory — открыть инвентарь\n" +
      "/help — список команд",
      env
    );
  }

  if (command === "/mine") {
    return mine(chatId, user, env);
  }

  if (command === "/inventory") {
    return inventory(chatId, user, env);
  }

  if (command === "/help") {
    return sendMessage(
      chatId,
      "📖 <b>КОМАНДЫ THE MINE</b>\n\n" +
      "/start — начать игру\n" +
      "/mine — добывать руду\n" +
      "/inventory — инвентарь\n" +
      "/help — помощь",
      env
    );
  }

  return sendMessage(chatId, "❓ Неизвестная команда. Напиши /help.", env);
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("THE MINE is running!");
    }

    try {
      const update = await request.json();
      await handleUpdate(update, env);

      return new Response("OK");
    } catch (error) {
      console.error("Bot error:", error);

      return new Response("Internal error", { status: 500 });
    }
  }
};
