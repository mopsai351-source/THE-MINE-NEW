// THE MINE — Cloudflare Worker + Telegram Bot API + D1

const ORES = [
  { name: "Камень", rarity: "Обычная", weight: 50, value: 1 },
  { name: "Уголь", rarity: "Обычная", weight: 25, value: 2 },
  { name: "Железо", rarity: "Необычная", weight: 15, value: 3 },
  { name: "Золото", rarity: "Редкая", weight: 8, value: 4 },
  { name: "Алмаз", rarity: "Легендарная", weight: 2, value: 5 }
];

const MULTIPLIERS = [2, 3, 6, 10, 16];
const EVENT_TYPES = ["RAINBOW", "FALLING_ORE", "ORE_RITUAL"];

const now = () => Math.floor(Date.now() / 1000);
const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;"
}[c]));

const isOwner = (env, id) =>
  String(id) === String(env.OWNER_ID || "");

const mainKeyboard = {
  inline_keyboard: [
    [
      { text: "⛏️ Шахта", callback_data: "mine" },
      { text: "🎒 Инвентарь", callback_data: "inventory" }
    ],
    [
      { text: "🔮 Ритуал", callback_data: "ritual" },
      { text: "👹 Монстр", callback_data: "monster" }
    ],
    [
      { text: "🎟️ Промокод", callback_data: "code" },
      { text: "👑 VIP", callback_data: "vip" }
    ],
    [{ text: "ℹ️ Помощь", callback_data: "help" }]
  ]
};

const ownerKeyboard = {
  inline_keyboard: [
    [
      { text: "📢 Global Message", callback_data: "adm:broadcast" },
      { text: "🏷️ Owner Tag", callback_data: "adm:tag" }
    ],
    [
      { text: "📋 Launch Update", callback_data: "adm:launchupdate" },
      { text: "✏️ Update Text", callback_data: "adm:updatetext" }
    ],
    [
      { text: "🎉 Launch Event", callback_data: "adm:event" },
      { text: "⛔ Stop Events", callback_data: "adm:stopevents" }
    ],
    [
      { text: "👹 Launch Monster", callback_data: "adm:monster" },
      { text: "📊 Statistics", callback_data: "adm:stats" }
    ],
    [
      { text: "🎟️ Create Code", callback_data: "adm:createcode" },
      { text: "📚 View Codes", callback_data: "adm:viewcodes" }
    ],
    [{ text: "⬅️ Главное меню", callback_data: "menu" }]
  ]
};

// Telegram API

async function tg(env, method, body) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data.ok) {
    throw new Error(
      `Telegram ${method}: ${data.description || response.status}`
    );
  }

  return data.result;
}

async function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...(keyboard ? { reply_markup: keyboard } : {})
  });
}

async function answer(env, id, text = "") {
  try {
    await tg(env, "answerCallbackQuery", {
      callback_query_id: id,
      text,
      show_alert: false
    });
  } catch (error) {
    console.error(error);
  }
}

// D1 helpers

async function q(env, sql, ...args) {
  return env.DB.prepare(sql).bind(...args).run();
}

async function first(env, sql, ...args) {
  return env.DB.prepare(sql).bind(...args).first();
}

async function all(env, sql, ...args) {
  const result = await env.DB.prepare(sql).bind(...args).all();
  return result.results || [];
}

async function setting(env, key, fallback = "") {
  const result = await first(
    env,
    "SELECT setting_value FROM bot_settings WHERE setting_key = ?",
    key
  );

  return result?.setting_value ?? fallback;
}

async function setSetting(env, key, value) {
  await q(
    env,
    `INSERT INTO bot_settings(setting_key, setting_value)
     VALUES(?, ?)
     ON CONFLICT(setting_key)
     DO UPDATE SET setting_value = excluded.setting_value`,
    key,
    String(value)
  );
}

// Players and inventory

async function player(env, user) {
  await q(
    env,
    `INSERT INTO players(user_id, username)
     VALUES(?, ?)
     ON CONFLICT(user_id)
     DO UPDATE SET username = excluded.username`,
    user.id,
    user.username || null
  );
}

async function giveOre(env, userId, ore, amount = 1) {
  await q(
    env,
    `INSERT INTO inventory(user_id, item_name, rarity, quantity)
     VALUES(?, ?, ?, ?)
     ON CONFLICT(user_id, item_name)
     DO UPDATE SET quantity = quantity + excluded.quantity`,
    userId,
    ore.name,
    ore.rarity,
    amount
  );
}

function rollOre() {
  let number = Math.random() * 100;

  for (const ore of ORES) {
    number -= ore.weight;

    if (number < 0) {
      return ore;
    }
  }

  return ORES[0];
}

async function activeEvents(env) {
  return all(
    env,
    "SELECT * FROM events WHERE active = 1 AND ends_at > ?",
    now()
  );
}

async function multiplier(env) {
  const event = await first(
    env,
    `SELECT multiplier FROM events
     WHERE active = 1 AND ends_at > ?
     ORDER BY multiplier DESC LIMIT 1`,
    now()
  );

  return Math.max(1, Number(event?.multiplier || 1));
}

async function inventoryText(env, userId) {
  const rows = await all(
    env,
    `SELECT item_name, rarity, quantity
     FROM inventory
     WHERE user_id = ? AND quantity > 0
     ORDER BY quantity DESC`,
    userId
  );

  if (!rows.length) {
    return "🎒 Инвентарь пока пуст.";
  }

  return "🎒 <b>ТВОЙ ИНВЕНТАРЬ</b>\n\n" +
    rows.map(item =>
      `${esc(item.item_name)} — ${item.quantity} шт. (${esc(item.rarity)})`
    ).join("\n");
}

// Mining

async function mine(env, chatId, user) {
  await player(env, user);

  const events = await activeEvents(env);
  let ore = rollOre();
  let bonus = "";

  if (
    events.some(e => e.event_type === "RAINBOW") &&
    Math.random() < 0.30
  ) {
    ore = {
      name: "Радужная руда",
      rarity: "Радужная",
      value: 6
    };

    bonus = "\n🌈 Сработал Rainbow Event!";
  }

  const falling = events.find(
    e => e.event_type === "FALLING_ORE"
  );

  if (falling && Math.random() < 0.15) {
    const claims = await first(
      env,
      `SELECT COUNT(*) AS n FROM event_player_claims
       WHERE event_id = ? AND user_id = ?
       AND claim_type LIKE 'falling%'`,
      falling.id,
      user.id
    );

    if ((claims?.n || 0) < 2) {
      const claimType =
        (claims?.n || 0) === 0 ? "falling1" : "falling2";

      await q(
        env,
        `INSERT OR IGNORE INTO event_player_claims
         (event_id, user_id, claim_type, amount)
         VALUES(?, ?, ?, 1)`,
        falling.id,
        user.id,
        claimType
      );

      ore = {
        name: "Падающая руда",
        rarity: "Событийная",
        value: 5
      };

      bonus = "\n☄️ Falling Ore!";
    }
  }

  const mult = await multiplier(env);

  await giveOre(env, user.id, ore, mult);

  await q(
    env,
    "UPDATE players SET coins = coins + ? WHERE user_id = ?",
    ore.value * mult,
    user.id
  );

  await send(
    env,
    chatId,
    `⛏️ Ты добыл: <b>${esc(ore.name)}</b>
💎 Редкость: ${esc(ore.rarity)}
📦 Количество: ${mult}
🪙 Монеты: +${ore.value * mult}${bonus}`,
    mainKeyboard
  );
}

// Inventory

async function showInventory(env, chatId, userId) {
  const p = await first(
    env,
    "SELECT coins, vip_until FROM players WHERE user_id = ?",
    userId
  );

  const text = await inventoryText(env, userId);

  await send(
    env,
    chatId,
    `${text}

🪙 Монеты: ${p?.coins ?? 0}
👑 VIP: ${p?.vip_until > now() ? "Активен" : "Не активен"}`,
    mainKeyboard
  );
}

// Ore Ritual

async function ritual(env, chatId, userId) {
  const event = await first(
    env,
    `SELECT * FROM events
     WHERE event_type = 'ORE_RITUAL'
     AND active = 1 AND ends_at > ?
     ORDER BY id DESC LIMIT 1`,
    now()
  );

  if (!event) {
    return send(env, chatId, "🔮 Ритуал сейчас не активен.", mainKeyboard);
  }

  const claim = await first(
    env,
    `SELECT id FROM event_player_claims
     WHERE event_id = ? AND user_id = ?
     AND claim_type = 'ritual'`,
    event.id,
    userId
  );

  if (claim) {
    return send(env, chatId, "Ты уже использовал ритуал в этом событии.", mainKeyboard);
  }

  const gold = await first(
    env,
    `SELECT quantity FROM inventory
     WHERE user_id = ? AND item_name = 'Золото'`,
    userId
  );

  if ((gold?.quantity || 0) < 3) {
    return send(env, chatId, "Для ритуала нужны 3 золотые руды.", mainKeyboard);
  }

  const result = await env.DB.batch([
    env.DB.prepare(
      `UPDATE inventory
       SET quantity = quantity - 3
       WHERE user_id = ? AND item_name = 'Золото'
       AND quantity >= 3`
    ).bind(userId),

    env.DB.prepare(
      `INSERT INTO inventory(user_id, item_name, rarity, quantity)
       VALUES(?, 'Алмаз', 'Легендарная', 1)
       ON CONFLICT(user_id, item_name)
       DO UPDATE SET quantity = quantity + 1`
    ).bind(userId),

    env.DB.prepare(
      `INSERT OR IGNORE INTO event_player_claims
       (event_id, user_id, claim_type, amount)
       VALUES(?, ?, 'ritual', 1)`
    ).bind(event.id, userId)
  ]);

  if (result[0].meta?.changes !== 1) {
    return send(env, chatId, "Не удалось провести обмен.", mainKeyboard);
  }

  await send(
    env,
    chatId,
    "🔮 Ритуал завершён! Ты обменял 3 золота на 1 алмаз.",
    mainKeyboard
  );
}

// Monster

async function monsterInfo(env, chatId) {
  const monster = await first(
    env,
    "SELECT * FROM monster WHERE id = 1"
  );

  const active = monster?.active && monster.ends_at > now();

  await send(
    env,
    chatId,
    active
      ? `👹 <b>Монстр активен!</b>\n❤️ HP: ${monster.hp}`
      : "👹 Монстр сейчас не активен.",
    active
      ? {
          inline_keyboard: [
            [{ text: "⚔️ Атаковать", callback_data: "attack" }],
            [{ text: "⬅️ Меню", callback_data: "menu" }]
          ]
        }
      : mainKeyboard
  );
}

async function attack(env, chatId, user) {
  await player(env, user);

  const monster = await first(
    env,
    "SELECT * FROM monster WHERE id = 1"
  );

  if (!monster?.active || monster.ends_at <= now()) {
    return send(env, chatId, "Монстр сейчас не активен.", mainKeyboard);
  }

  const cooldown = await first(
    env,
    `SELECT expires_at FROM player_cooldowns
     WHERE user_id = ? AND action = 'attack'`,
    user.id
  );

  if (cooldown?.expires_at > now()) {
    return send(
      env,
      chatId,
      `⏳ Подожди ${cooldown.expires_at - now()} сек.`,
      {
        inline_keyboard: [
          [{ text: "⚔️ Ещё раз", callback_data: "attack" }]
        ]
      }
    );
  }

  await q(
    env,
    `INSERT INTO player_cooldowns(user_id, action, expires_at)
     VALUES(?, 'attack', ?)
     ON CONFLICT(user_id, action)
     DO UPDATE SET expires_at = excluded.expires_at`,
    user.id,
    now() + 5
  );

  await q(
    env,
    "UPDATE monster SET hp = MAX(0, hp - 1) WHERE id = 1 AND active = 1 AND hp > 0"
  );

  const fresh = await first(
    env,
    "SELECT hp FROM monster WHERE id = 1"
  );

  let reward = "";

  if (fresh.hp === 0) {
    await q(
      env,
      "UPDATE monster SET active = 0 WHERE id = 1"
    );

    const previous = await first(
      env,
      "SELECT total_reward FROM monster_player_rewards WHERE user_id = ?",
      user.id
    );

    const allowed = Math.max(
      0,
      160 - (previous?.total_reward || 0)
    );

    const amount = Math.min(
      10 * (await multiplier(env)),
      allowed
    );

    if (amount > 0) {
      await giveOre(
        env,
        user.id,
        { name: "Железо", rarity: "Необычная" },
        amount
      );

      await q(
        env,
        `INSERT INTO monster_player_rewards(user_id, total_reward)
         VALUES(?, ?)
         ON CONFLICT(user_id)
         DO UPDATE SET total_reward = total_reward + excluded.total_reward`,
        user.id,
        amount
      );
    }

    reward = `\n🎁 Награда победителю: ${amount} железа.`;
  }

  await send(
    env,
    chatId,
    `⚔️ Ты нанёс 1 урон!\n❤️ Осталось HP: ${fresh.hp}${reward}`,
    mainKeyboard
  );
}

// Promo codes

async function startCode(env, chatId, userId) {
  await q(
    env,
    `INSERT INTO admin_sessions(user_id, action, payload)
     VALUES(?, 'redeem_code', '')
     ON CONFLICT(user_id)
     DO UPDATE SET action = 'redeem_code', payload = ''`,
    userId
  );

  await send(env, chatId, "🎟️ Отправь промокод следующим сообщением.");
}

async function redeemCode(env, chatId, userId, text) {
  const code = text.trim().toUpperCase();

  const promo = await first(
    env,
    `SELECT * FROM promo_codes
     WHERE code = ? AND active = 1
     AND uses < max_uses
     AND (expires_at = 0 OR expires_at > ?)`,
    code,
    now()
  );

  if (!promo) {
    return send(env, chatId, "❌ Код недействителен или закончился.", mainKeyboard);
  }

  try {
    const result = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO code_redemptions(code_id, user_id) VALUES(?, ?)"
      ).bind(promo.id, userId),

      env.DB.prepare(
        `UPDATE promo_codes SET uses = uses + 1
         WHERE id = ? AND active = 1
         AND uses < max_uses
         AND (expires_at = 0 OR expires_at > ?)`
      ).bind(promo.id, now())
    ]);

    if (result[1].meta?.changes !== 1) {
      throw new Error("Promo limit reached");
    }

    if (promo.reward_type === "coins") {
      await q(
        env,
        "UPDATE players SET coins = coins + ? WHERE user_id = ?",
        promo.reward_amount,
        userId
      );
    }

    if (promo.reward_type === "ore") {
      await giveOre(
        env,
        userId,
        {
          name: promo.reward_name,
          rarity: promo.reward_rarity
        },
        promo.reward_amount
      );
    }

    if (promo.reward_type === "vip") {
      await q(
        env,
        `UPDATE players
         SET vip_until = MAX(vip_until, ?) + ?
         WHERE user_id = ?`,
        now(),
        promo.vip_seconds,
        userId
      );
    }

    await q(
      env,
      "DELETE FROM admin_sessions WHERE user_id = ?",
      userId
    );

    return send(env, chatId, "✅ Промокод активирован!", mainKeyboard);

  } catch (error) {
    await q(
      env,
      "DELETE FROM code_redemptions WHERE code_id = ? AND user_id = ?",
      promo.id,
      userId
    );

    return send(
      env,
      chatId,
      "❌ Код уже использован или его лимит закончился.",
      mainKeyboard
    );
  }
}

// Admin sessions

async function session(env, userId, action, payload = "") {
  await q(
    env,
    `INSERT INTO admin_sessions(user_id, action, payload)
     VALUES(?, ?, ?)
     ON CONFLICT(user_id)
     DO UPDATE SET action = excluded.action,
     payload = excluded.payload,
     updated_at = unixepoch()`,
    userId,
    action,
    payload
  );
}

async function adminInput(env, chatId, userId, text) {
  const s = await first(
    env,
    "SELECT action, payload FROM admin_sessions WHERE user_id = ?",
    userId
  );

  if (!s) return false;

  const value = text.trim();

  if (s.action === "redeem_code") {
    await redeemCode(env, chatId, userId, value);
    return true;
  }

  if (!isOwner(env, userId)) {
    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);
    return false;
  }

  if (s.action === "tag") {
    await setSetting(env, "owner_tag", value.slice(0, 40));
    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);
    await send(env, chatId, "✅ Owner Tag обновлён.", ownerKeyboard);
    return true;
  }

  if (s.action === "updatetext") {
    await setSetting(env, "update_text", value.slice(0, 3500));
    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);
    await send(env, chatId, "✅ Текст обновления сохранён.", ownerKeyboard);
    return true;
  }

  if (s.action === "broadcast") {
    await q(
      env,
      "INSERT INTO broadcasts(message) VALUES(?)",
      value.slice(0, 3500)
    );

    const users = await all(
      env,
      "SELECT user_id FROM players ORDER BY user_id"
    );

    let sent = 0;

    for (const user of users) {
      try {
        await send(
          env,
          user.user_id,
          `📢 <b>${esc(await setting(env, "owner_tag", "THE MINE"))}</b>\n\n${esc(value.slice(0, 3500))}`
        );
        sent++;
      } catch (error) {
        console.error("Broadcast failed:", user.user_id, error.message);
      }
    }

    await q(
      env,
      `UPDATE broadcasts
       SET sent_count = ?, status = 'done'
       WHERE id = (SELECT MAX(id) FROM broadcasts)`,
      sent
    );

    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);

    await send(
      env,
      chatId,
      `📢 Рассылка завершена. Доставлено: ${sent}/${users.length}.`,
      ownerKeyboard
    );

    return true;
  }

  if (s.action === "event") {
    const [type, duration, multiplierRaw] = value.split(/\s+/);
    const minutes = Number(duration);
    const mult = Number(multiplierRaw || 1);

    if (
      !EVENT_TYPES.includes(type) ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > 10080 ||
      ![1, ...MULTIPLIERS].includes(mult)
    ) {
      await send(
        env,
        chatId,
        "Формат: RAINBOW 60 2\nТип: RAINBOW, FALLING_ORE или ORE_RITUAL."
      );
      return true;
    }

    await q(
      env,
      `INSERT INTO events(event_type, active, ends_at, multiplier)
       VALUES(?, 1, ?, ?)`,
      type,
      now() + minutes * 60,
      mult
    );

    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);
    await send(env, chatId, "✅ Событие запущено.", ownerKeyboard);
    return true;
  }

  if (s.action === "createcode") {
    const parts = value.split(/\s+/);
    const [code, type] = parts;

    if (!/^[A-Z0-9_-]{3,24}$/i.test(code || "")) {
      await send(env, chatId, "Неверный формат кода.");
      return true;
    }

    if (type === "ore") {
      if (parts.length !== 7) {
        await send(
          env,
          chatId,
          "Формат: CODE ore Название Редкость Количество Лимит Минуты"
        );
        return true;
      }

      const [, , name, rarity, amountRaw, limitRaw, minutesRaw] = parts;
      const amount = Number(amountRaw);
      const limit = Number(limitRaw);
      const minutes = Number(minutesRaw);

      if (
        !Number.isInteger(amount) || amount < 1 || amount > 10000 ||
        !Number.isInteger(limit) || limit < 1 ||
        !Number.isInteger(minutes) || minutes < 0
      ) {
        await send(env, chatId, "Проверь количество, лимит и срок.");
        return true;
      }

      await q(
        env,
        `INSERT INTO promo_codes
         (code, reward_type, reward_name, reward_rarity,
          reward_amount, max_uses, expires_at)
         VALUES(?, 'ore', ?, ?, ?, ?, ?)`,
        code.toUpperCase(),
        name,
        rarity,
        amount,
        limit,
        minutes ? now() + minutes * 60 : 0
      );

    } else if (type === "coins" || type === "vip") {
      const amount = Number(parts[2]);
      const limit = Number(parts[3]);
      const minutes = Number(parts[4]);

      if (
        parts.length !== 5 ||
        !Number.isInteger(amount) || amount < 1 ||
        !Number.isInteger(limit) || limit < 1 ||
        !Number.isInteger(minutes) || minutes < 0
      ) {
        await send(env, chatId, "Формат: CODE coins 500 10 1440");
        return true;
      }

      await q(
        env,
        `INSERT INTO promo_codes
         (code, reward_type, reward_amount, vip_seconds,
          max_uses, expires_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
        code.toUpperCase(),
        type,
        amount,
        type === "vip" ? amount * 3600 : 0,
        limit,
        minutes ? now() + minutes * 60 : 0
      );

    } else {
      await send(env, chatId, "Тип награды: coins, vip или ore.");
      return true;
    }

    await q(env, "DELETE FROM admin_sessions WHERE user_id = ?", userId);

    await send(
      env,
      chatId,
      `✅ Промокод <code>${esc(code.toUpperCase())}</code> создан.`,
      ownerKeyboard
    );

    return true;
  }

  return false;
}

// Owner panel

async function ownerAction(env, chatId, userId, action) {
  if (!isOwner(env, userId)) {
    return send(env, chatId, "⛔ Нет доступа.");
  }

  const inputActions = [
    "broadcast",
    "tag",
    "updatetext",
    "createcode",
    "event"
  ];

  if (inputActions.includes(action)) {
    await session(env, userId, action);

    const prompts = {
      broadcast: "Отправь текст глобального сообщения.",
      tag: "Отправь новый Owner Tag.",
      updatetext: "Отправь новый текст обновления.",
      createcode:
        "Форматы:\nCODE coins 500 10 1440\nCODE vip 1 10 1440\nCODE ore Алмаз Легендарная 1 10 1440",
      event:
        "Формат: RAINBOW 60 2\nFALLING_ORE 60 1\nORE_RITUAL 60 1\nДлительность в минутах."
    };

    return send(env, chatId, prompts[action]);
  }

  if (action === "launchupdate") {
    const text = await setting(env, "update_text", "");

    if (!text) {
      return send(env, chatId, "Сначала задай текст обновления.", ownerKeyboard);
    }

    await setSetting(env, "update_active", "1");

    const users = await all(env, "SELECT user_id FROM players");
    let count = 0;

    for (const user of users) {
      try {
        await send(
          env,
          user.user_id,
          "📋 <b>ОБНОВЛЕНИЕ</b>\n\n" + esc(text)
        );
        count++;
      } catch (error) {
        console.error(error);
      }
    }

    return send(
      env,
      chatId,
      `✅ Обновление отправлено ${count} игрокам.`,
      ownerKeyboard
    );
  }

  if (action === "stopevents") {
    await q(env, "UPDATE events SET active = 0 WHERE active = 1");
    return send(env, chatId, "⛔ Все события остановлены.", ownerKeyboard);
  }

  if (action === "monster") {
    await q(
      env,
      "UPDATE monster SET active = 1, hp = 25, ends_at = ? WHERE id = 1",
      now() + 3600
    );

    await q(env, "DELETE FROM monster_player_rewards");

    return send(
      env,
      chatId,
      "👹 Монстр запущен на 60 минут с 25 HP.",
      ownerKeyboard
    );
  }

  if (action === "stats") {
    const players = await first(env, "SELECT COUNT(*) AS n FROM players");
    const codes = await first(env, "SELECT COUNT(*) AS n FROM promo_codes");
    const events = await first(
      env,
      "SELECT COUNT(*) AS n FROM events WHERE active = 1 AND ends_at > ?",
      now()
    );

    const monster = await first(
      env,
      "SELECT active, hp FROM monster WHERE id = 1"
    );

    return send(
      env,
      chatId,
      `📊 <b>СТАТИСТИКА</b>
Игроков: ${players.n}
Промокодов: ${codes.n}
Активных событий: ${events.n}
Монстр: ${monster?.active ? "Активен" : "Не активен"} (${monster?.hp ?? 0} HP)`,
      ownerKeyboard
    );
  }

  if (action === "viewcodes") {
    const rows = await all(
      env,
      `SELECT code, reward_type, reward_amount, uses,
       max_uses, expires_at FROM promo_codes
       ORDER BY id DESC LIMIT 20`
    );

    const text = rows.length
      ? "🎟️ <b>ПОСЛЕДНИЕ КОДЫ</b>\n" +
        rows.map(c =>
          `${esc(c.code)} — ${esc(c.reward_type)} ${c.reward_amount}; ` +
          `${c.uses}/${c.max_uses}; ` +
          `${c.expires_at && c.expires_at < now() ? "истёк" : "действует"}`
        ).join("\n")
      : "Кодов пока нет.";

    return send(env, chatId, text, ownerKeyboard);
  }
}

// Callbacks

async function handleCallback(env, callback) {
  const data = callback.data || "";
  const chatId = callback.message.chat.id;
  const user = callback.from;

  await player(env, user);
  await answer(env, callback.id);

  if (data === "menu") {
    return send(env, chatId, "⛏️ <b>THE MINE</b>\nВыбери действие:", mainKeyboard);
  }

  if (data === "mine") return mine(env, chatId, user);
  if (data === "inventory") return showInventory(env, chatId, user.id);
  if (data === "ritual") return ritual(env, chatId, user.id);
  if (data === "monster") return monsterInfo(env, chatId);
  if (data === "attack") return attack(env, chatId, user);
  if (data === "code") return startCode(env, chatId, user.id);

  if (data === "vip") {
    const p = await first(
      env,
      "SELECT vip_until FROM players WHERE user_id = ?",
      user.id
    );

    return send(
      env,
      chatId,
      p?.vip_until > now()
        ? `👑 VIP активен до ${new Date(p.vip_until * 1000).toLocaleString("ru-RU")}`
        : "👑 VIP не активен.",
      mainKeyboard
    );
  }

  if (data === "help") {
    return send(
      env,
      chatId,
      "/start — меню\n/mine — добыча\n/inventory — инвентарь\n/code — промокод\n/admin — панель владельца",
      mainKeyboard
    );
  }

  if (data.startsWith("adm:")) {
    return ownerAction(env, chatId, user.id, data.slice(4));
  }
}

// Messages

async function handleMessage(env, message) {
  if (!message?.from || !message?.chat) return;

  const user = message.from;
  const chatId = message.chat.id;
  const text = String(message.text || "").trim();

  await player(env, user);

  if (!text) return;

  const handled = await adminInput(env, chatId, user.id, text);
  if (handled) return;

  const command = text
    .split(/\s+/)[0]
    .split("@")[0]
    .toLowerCase();

  if (command === "/start") {
    return send(
      env,
      chatId,
      "⛏️ <b>Добро пожаловать в THE MINE!</b>\nТвоя шахта уже ждёт.",
      mainKeyboard
    );
  }

  if (command === "/mine") return mine(env, chatId, user);
  if (command === "/inventory") return showInventory(env, chatId, user.id);
  if (command === "/ritual") return ritual(env, chatId, user.id);
  if (command === "/attack") return attack(env, chatId, user);
  if (command === "/code") return startCode(env, chatId, user.id);

  if (command === "/help") {
    return send(
      env,
      chatId,
      "/start — меню\n/mine — добыча\n/inventory — инвентарь\n/ritual — ритуал события\n/attack — атака монстра\n/code — промокод\n/admin — Owner Panel",
      mainKeyboard
    );
  }

  if (command === "/admin") {
    return isOwner(env, user.id)
      ? send(env, chatId, "👑 <b>OWNER PANEL</b>", ownerKeyboard)
      : send(env, chatId, "⛔ Нет доступа.");
  }

  return send(env, chatId, "Не понял команду. Используй /help.", mainKeyboard);
}

// Cloudflare Worker entry point

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("THE MINE Worker online ⛏️");
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    try {
      const update = await request.json();

      if (update.callback_query) {
        await handleCallback(env, update.callback_query);
      } else if (update.message) {
        await handleMessage(env, update.message);
      }

      return new Response("OK");

    } catch (error) {
      console.error("THE MINE update error:", error?.stack || error);
      return new Response("Internal error", { status: 500 });
    }
  }
};
