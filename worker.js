const GEMINI_MODEL = 'gemini-2.5-flash';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response('Pantry bot is alive.', { status: 200 });
    }
    try {
      const update = await request.json();
      const message = update.message;
      if (!message) return new Response('ok');

      const chatId = message.chat.id;
      const chatType = message.chat.type;
      const isGroup = chatType === 'group' || chatType === 'supergroup';
      const text = message.text || message.caption || '';

      if (message.voice || message.audio) {
        await handleAudio(message, env);
        return new Response('ok');
      }

      if (message.photo) {
        await handlePhoto(message, env);
        return new Response('ok');
      }

      const cleanText = text.replace(/^\/([a-z_]+)@\S+/i, '/$1');
      const cmdMatch = cleanText.match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
      const cmd = cmdMatch ? cmdMatch[1].toLowerCase() : null;
      const args = cmdMatch ? (cmdMatch[2] || '').trim() : '';

      if (cmd === 'start' || cmd === 'help') {
        await sendMessage(env.BOT_TOKEN, chatId, welcomeMessage());
      } else if (cmd === 'list') {
        await handleList(env, chatId);
      } else if (cmd === 'clear') {
        await env.PANTRY.delete(`inventory:${chatId}`);
        await env.PANTRY.delete(`last_recipe:${chatId}`);
        await sendMessage(env.BOT_TOKEN, chatId, "Inventory cleared.");
      } else if (cmd === 'undo') {
        await handleUndo(env, chatId);
      } else if (cmd === 'used') {
        await handleUsed(env, chatId, args);
      } else if (cmd === 'add') {
        await handleAdd(env, chatId, args);
      } else if (cmd === 'cook') {
        await handleCook(env, chatId, args, false);
      } else if (cmd === 'another') {
        await handleCook(env, chatId, args, true);
      } else if (cmd === 'have') {
        await handleHave(env, chatId, args);
      } else if (cmd === 'briefing') {
        await sendMorningBriefing(env, chatId, true);
      } else if (cmd && !isGroup) {
        await sendMessage(env.BOT_TOKEN, chatId,
          "Unknown command. Try /list, /cook, /another, /have <dish>, /used, /add, /briefing, /undo, /clear.");
      }
      return new Response('ok');
    } catch (err) {
      console.error('Error:', err.message, err.stack);
      return new Response('error', { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    console.log('Cron fired at', new Date().toISOString());
    const list = await env.PANTRY.list({ prefix: 'inventory:' });
    for (const key of list.keys) {
      const chatId = key.name.replace('inventory:', '');
      const chatIdNum = chatId.includes('-') ? parseInt(chatId) : Number(chatId);
      try {
        await sendMorningBriefing(env, chatIdNum, false);
      } catch (e) {
        console.error(`Briefing failed for ${chatId}:`, e.message);
      }
    }
  }
};

function welcomeMessage() {
  return "Hi! I'm your pantry bot.\n\n" +
    "You can:\n" +
    "• Send a PHOTO of food — I'll log what I see with expiry dates\n" +
    "• Send a VOICE NOTE — describe edits (\"add 6 eggs expiring in 5 days, remove cooked food\")\n" +
    "• Use TYPED commands below\n\n" +
    "Inventory:\n" +
    "/list — show what's in inventory\n" +
    "/add <description> — add manually (e.g. /add milk 1L)\n" +
    "/used <item> or /used <amount> <item> — mark as used\n" +
    "/undo — revert the last change\n" +
    "/clear — wipe inventory\n\n" +
    "Cooking:\n" +
    "/cook — recipe using items expiring soon\n" +
    "/cook <ingredient> — recipe around a specific item\n" +
    "/another — different recipe than the last one\n" +
    "/have <dish> — what I have/need to make a dish\n\n" +
    "Briefing:\n" +
    "/briefing — today's expiry update and recipe suggestion\n" +
    "(automatic every morning at 8am)\n\n" +
    "/help — show this message";
}

async function handleAudio(message, env) {
  const chatId = message.chat.id;
  const audio = message.voice || message.audio;
  if (!audio) return;
  const fileId = audio.file_id;
  const mimeType = audio.mime_type || 'audio/ogg';

  await sendMessage(env.BOT_TOKEN, chatId, "Got your voice note. Listening...");

  const fileInfoResp = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${fileId}`
  );
  const fileInfo = await fileInfoResp.json();
  if (!fileInfo.ok) {
    await sendMessage(env.BOT_TOKEN, chatId, "Couldn't fetch the audio from Telegram.");
    return;
  }

  const filePath = fileInfo.result.file_path;
  const audioResp = await fetch(
    `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`
  );
  const audioBuffer = await audioResp.arrayBuffer();
  const base64Audio = arrayBufferToBase64(audioBuffer);

  const items = await getInventory(env, chatId);
  const inventoryDescription = items.length === 0
    ? 'EMPTY (nothing in inventory yet)'
    : items.map((item, idx) => {
        const d = daysUntil(item.expires_at);
        const urgency = d <= 0 ? 'EXPIRED' : `${d}d left`;
        return `[${idx}] ${item.name} (${item.quantity}, ${urgency})`;
      }).join('\n');

  const today = new Date().toISOString().slice(0, 10);
  const prompt = `Listen to the user's voice note. They are updating their pantry inventory.

Their current inventory (with index numbers in brackets):
${inventoryDescription}

Today's date is ${today}.

Parse what the user says and return STRUCTURED JSON like this:
{
  "transcript": "<a short paraphrase of what the user said>",
  "operations": [
    <list of operations>
  ]
}

Each operation must be one of:
- {"action": "remove", "item_index": <number from inventory above>}
- {"action": "add", "name": "<item>", "quantity": "<quantity>", "expires_in_days": <number>}

Rules for REMOVE:
- item_index must match an actual item index from the inventory list above
- If multiple inventory items share the same name, use details from the voice (e.g. "small amount", "1 bag", "the one in the bottle") to pick the right one
- If you cannot find a clear match, skip that removal and note it in the transcript

Rules for ADD:
- If user doesn't specify quantity, use a sensible default: "1" or "1 packet"
- If user doesn't specify expiry, use realistic shelf life: raw veg 3-7 days, leafy greens 2-4 days, dairy 5-14 days, eggs 14 days, bread 5-7 days, packaged 30+ days, leftovers 2-3 days, cooked food 2-3 days
- If user mentions count and form (e.g. "20 slices in a packet"), capture both in quantity like "1 packet (20 slices)"

Return ONLY the JSON object. No markdown, no code fences, no extra text.`;

  const geminiResp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: mimeType, data: base64Audio } }
          ]
        }]
      })
    }
  );

  const geminiData = await geminiResp.json();
  if (!geminiResp.ok) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Gemini error:\n${JSON.stringify(geminiData).slice(0, 400)}`);
    return;
  }

  let responseText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
  responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(responseText);
  } catch (e) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Couldn't understand the voice note. Raw response:\n\n${responseText.slice(0, 400)}`);
    return;
  }

  const operations = Array.isArray(parsed.operations) ? parsed.operations : [];
  const transcript = parsed.transcript || '(no transcript)';

  if (operations.length === 0) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `I heard: "${transcript}"\n\nBut I couldn't extract any clear changes. Try again with more specific instructions?`);
    return;
  }

  // Save previous state for /undo
  await env.PANTRY.put(`previous_inventory:${chatId}`, JSON.stringify(items));

  // Execute removals first (using indices from original inventory)
  let working = [...items];
  const removed = [];
  const added = [];
  const skipped = [];

  const indicesToRemove = new Set();
  for (const op of operations) {
    if (op.action === 'remove') {
      const idx = op.item_index;
      if (typeof idx === 'number' && idx >= 0 && idx < items.length && !indicesToRemove.has(idx)) {
        indicesToRemove.add(idx);
        removed.push(items[idx]);
      } else {
        skipped.push(`remove (index ${idx})`);
      }
    }
  }
  working = working.filter((_, idx) => !indicesToRemove.has(idx));

  // Then handle adds
  const now = new Date();
  for (const op of operations) {
    if (op.action === 'add') {
      if (!op.name) {
        skipped.push('add (missing name)');
        continue;
      }
      const expires = new Date(now);
      expires.setDate(expires.getDate() + (typeof op.expires_in_days === 'number' ? op.expires_in_days : 7));
      const newItem = {
        name: op.name,
        quantity: op.quantity || '1',
        added_at: now.toISOString().slice(0, 10),
        expires_at: expires.toISOString().slice(0, 10)
      };
      working.push(newItem);
      added.push(newItem);
    }
  }

  await env.PANTRY.put(`inventory:${chatId}`, JSON.stringify(working));

  const lines = [`Heard: "${transcript}"\n`];
  if (removed.length > 0) {
    lines.push(`Removed (${removed.length}):`);
    removed.forEach(item => lines.push(`• ${item.name} (${item.quantity})`));
    lines.push('');
  }
  if (added.length > 0) {
    lines.push(`Added (${added.length}):`);
    added.forEach(item => lines.push(`• ${item.name} (${item.quantity}) — expires ${item.expires_at}`));
    lines.push('');
  }
  if (skipped.length > 0) {
    lines.push(`Skipped: ${skipped.join(', ')}`);
    lines.push('');
  }
  lines.push(`Total in inventory: ${working.length}.`);
  lines.push(`Type /list to see all, or /undo to revert this change.`);

  await sendMessage(env.BOT_TOKEN, chatId, lines.join('\n'));
}

async function handleUndo(env, chatId) {
  const prev = await env.PANTRY.get(`previous_inventory:${chatId}`);
  if (!prev) {
    await sendMessage(env.BOT_TOKEN, chatId, "Nothing to undo.");
    return;
  }
  const current = await env.PANTRY.get(`inventory:${chatId}`);
  await env.PANTRY.put(`inventory:${chatId}`, prev);
  if (current) {
    await env.PANTRY.put(`previous_inventory:${chatId}`, current);
  }
  const restored = JSON.parse(prev);
  await sendMessage(env.BOT_TOKEN, chatId,
    `Reverted. Inventory restored to ${restored.length} items. Type /list to verify.`);
}

async function sendMorningBriefing(env, chatId, isManual) {
  const items = await getInventory(env, chatId);
  if (items.length === 0) {
    if (isManual) {
      await sendMessage(env.BOT_TOKEN, chatId, "Inventory is empty — nothing to brief on yet.");
    }
    return;
  }

  const expired = items.filter(i => daysUntil(i.expires_at) < 0);
  const today = items.filter(i => daysUntil(i.expires_at) === 0);
  const tomorrow = items.filter(i => daysUntil(i.expires_at) === 1);
  const dayAfter = items.filter(i => daysUntil(i.expires_at) === 2);
  const threeDays = items.filter(i => daysUntil(i.expires_at) === 3);

  const nothingUrgent = expired.length === 0 && today.length === 0 &&
    tomorrow.length === 0 && dayAfter.length === 0 && threeDays.length === 0;

  if (nothingUrgent) {
    if (isManual) {
      await sendMessage(env.BOT_TOKEN, chatId,
        "Good news — nothing's expiring in the next 3 days. You're all set.");
    }
    return;
  }

  const lines = ["Good morning! Here's your pantry update:\n"];
  if (expired.length > 0) lines.push(`EXPIRED (consider tossing): ${expired.map(i => i.name).join(', ')}`);
  if (today.length > 0) lines.push(`Expires TODAY: ${today.map(i => i.name).join(', ')}`);
  if (tomorrow.length > 0) lines.push(`Expires tomorrow: ${tomorrow.map(i => i.name).join(', ')}`);
  if (dayAfter.length > 0) lines.push(`Expires in 2 days: ${dayAfter.map(i => i.name).join(', ')}`);
  if (threeDays.length > 0) lines.push(`Expires in 3 days: ${threeDays.map(i => i.name).join(', ')}`);

  const cookable = [...today, ...tomorrow, ...dayAfter, ...threeDays];
  let recipeText = '';
  if (cookable.length > 0) {
    const inventoryDescription = items.map(item => {
      const d = daysUntil(item.expires_at);
      const urgency = d <= 0 ? 'EXPIRED' : d <= 3 ? `${d}d left` : 'fresh';
      return `${item.name} (${item.quantity}, ${urgency})`;
    }).join(', ');
    const focusDescription = cookable.map(i => i.name).join(', ');

    const prompt = `You're a friendly cooking assistant suggesting today's dish for a bachelor flatmate in India.

Full inventory: ${inventoryDescription}
MUST use at least one or two of these items (expiring within 3 days): ${focusDescription}

Suggest ONE quick simple dish (25 minutes or less) that uses these expiring items. Assume Indian pantry staples (salt, oil, common spices, onion, garlic, ginger).

Format EXACTLY (plain text, no markdown stars):

DISH: <name>
TIME: <minutes>

QUICK STEPS:
1. <short step>
2. <short step>
3. <short step>
4. <short step>`;

    try {
      const geminiResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        }
      );
      const geminiData = await geminiResp.json();
      if (geminiResp.ok) {
        recipeText = (geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
        const dishMatch = recipeText.match(/DISH:\s*(.+)/i);
        if (dishMatch) {
          await env.PANTRY.put(`last_recipe:${chatId}`, dishMatch[1].trim());
        }
      }
    } catch (e) {
      console.error('Gemini failed in briefing:', e.message);
    }
  }

  const fullMessage = lines.join('\n') +
    (recipeText ? `\n\n--- Today's suggestion ---\n${recipeText}` : '') +
    `\n\n/another for a different recipe, /list for everything.`;
  await sendMessage(env.BOT_TOKEN, chatId, fullMessage);
}

async function handlePhoto(message, env) {
  const chatId = message.chat.id;
  const photo = message.photo[message.photo.length - 1];
  const fileId = photo.file_id;

  await sendMessage(env.BOT_TOKEN, chatId, "Got it. Analyzing your photo with Gemini...");

  const fileInfoResp = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${fileId}`
  );
  const fileInfo = await fileInfoResp.json();
  if (!fileInfo.ok) {
    await sendMessage(env.BOT_TOKEN, chatId, "Couldn't fetch the photo from Telegram.");
    return;
  }

  const filePath = fileInfo.result.file_path;
  const imageResp = await fetch(
    `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${filePath}`
  );
  const imageBuffer = await imageResp.arrayBuffer();
  const base64Image = arrayBufferToBase64(imageBuffer);

  const today = new Date().toISOString().slice(0, 10);
  const prompt = `You're a kitchen assistant analyzing a photo of food items — could be a fridge, pantry, kitchen counter, grocery bag, or a single product.

List every food item you can clearly identify. For each item provide:
1. A specific item name. For raw ingredients use the simple name (e.g. "tomatoes", "paneer"). For prepared/cooked food, try to identify the specific dish (e.g. "aloo sabzi", "dal tadka", "biryani"). If you genuinely cannot tell what a prepared item is, SKIP it — do not use vague labels like "cooked food", "leftovers", or "prepared dish".
2. Approximate quantity (e.g. "3", "half a bottle", "1 packet", "200g")
3. Expected days until expiry from today (${today}), based on typical shelf life. Be realistic: raw veg 3-7 days, leafy greens 2-4 days, dairy 5-14 days, packaged 30+ days, cooked dishes 2-3 days.

Return ONLY a valid JSON array. No markdown, no code fences, no extra text.
Example: [{"name":"tomatoes","quantity":"3","expires_in_days":5},{"name":"paneer","quantity":"200g","expires_in_days":2}]
If no food items are clearly identifiable, return [].`;

  const geminiResp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: 'image/jpeg', data: base64Image } }
          ]
        }]
      })
    }
  );

  const geminiData = await geminiResp.json();
  if (!geminiResp.ok) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Gemini error:\n${JSON.stringify(geminiData).slice(0, 400)}`);
    return;
  }

  let responseText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
  responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();

  let newItems;
  try {
    newItems = JSON.parse(responseText);
  } catch (e) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Couldn't parse Gemini's reply:\n\n${responseText.slice(0, 400)}`);
    return;
  }

  if (!Array.isArray(newItems) || newItems.length === 0) {
    await sendMessage(env.BOT_TOKEN, chatId,
      "I didn't see any food items I could clearly identify. Try another angle or better lighting?");
    return;
  }

  const now = new Date();
  const itemsToAdd = newItems.map(item => {
    const expires = new Date(now);
    expires.setDate(expires.getDate() + (item.expires_in_days ?? 5));
    return {
      name: item.name,
      quantity: item.quantity || '?',
      added_at: now.toISOString().slice(0, 10),
      expires_at: expires.toISOString().slice(0, 10)
    };
  });

  const existing = await getInventory(env, chatId);
  await env.PANTRY.put(`previous_inventory:${chatId}`, JSON.stringify(existing));
  const merged = [...existing, ...itemsToAdd];
  await env.PANTRY.put(`inventory:${chatId}`, JSON.stringify(merged));

  const summary = itemsToAdd.map(item =>
    `• ${item.name} (${item.quantity}) — expires ${item.expires_at}`
  ).join('\n');
  await sendMessage(env.BOT_TOKEN, chatId,
    `Added ${itemsToAdd.length} items:\n\n${summary}\n\nTotal: ${merged.length}. /list to see all, /cook for a recipe, /undo to revert.`);
}

async function handleList(env, chatId) {
  const items = await getInventory(env, chatId);
  if (items.length === 0) {
    await sendMessage(env.BOT_TOKEN, chatId, "Your inventory is empty. Send me a photo to start logging!");
    return;
  }
  const sorted = [...items].sort((a, b) => a.expires_at.localeCompare(b.expires_at));
  const lines = sorted.map(item => {
    const daysLeft = daysUntil(item.expires_at);
    let badge;
    if (daysLeft < 0) badge = '[EXPIRED]';
    else if (daysLeft === 0) badge = '[TODAY]';
    else if (daysLeft === 1) badge = '[1d]';
    else badge = `[${daysLeft}d]`;
    return `${badge}  ${item.name} (${item.quantity})`;
  });
  await sendMessage(env.BOT_TOKEN, chatId,
    `Inventory (${items.length} items, sorted by expiry):\n\n${lines.join('\n')}`);
}

async function handleUsed(env, chatId, args) {
  if (!args) {
    await sendMessage(env.BOT_TOKEN, chatId,
      "Usage: /used <item> or /used <amount> <item>. Examples:\n/used paneer\n/used 3 eggs\n/used half milk\n/used all eggs");
    return;
  }
  const items = await getInventory(env, chatId);
  if (items.length === 0) {
    await sendMessage(env.BOT_TOKEN, chatId, "Your inventory is empty.");
    return;
  }

  const portionMatch = args.match(/^(\d+(?:\.\d+)?|half|quarter|all)\s+(.+)$/i);
  let portion = null;
  let query;
  if (portionMatch) {
    const p = portionMatch[1].toLowerCase();
    if (p === 'half') portion = 0.5;
    else if (p === 'quarter') portion = 0.25;
    else if (p === 'all') portion = null;
    else portion = parseFloat(p);
    query = portionMatch[2].toLowerCase();
  } else {
    query = args.toLowerCase();
  }

  const matches = items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.name.toLowerCase().includes(query));

  if (matches.length === 0) {
    const names = items.map(i => i.name).join(', ');
    await sendMessage(env.BOT_TOKEN, chatId,
      `No item matching "${query}". In inventory: ${names}`);
    return;
  }

  matches.sort((a, b) => a.item.expires_at.localeCompare(b.item.expires_at));
  const target = matches[0];

  await env.PANTRY.put(`previous_inventory:${chatId}`, JSON.stringify(items));

  if (portion !== null && typeof portion === 'number') {
    const qtyMatch = target.item.quantity.match(/^(\d+(?:\.\d+)?)(.*)$/);
    if (qtyMatch) {
      const currentQty = parseFloat(qtyMatch[1]);
      const unit = qtyMatch[2];
      const newQty = currentQty - portion;
      if (newQty > 0) {
        items[target.idx] = { ...target.item, quantity: `${newQty}${unit}` };
        await env.PANTRY.put(`inventory:${chatId}`, JSON.stringify(items));
        await sendMessage(env.BOT_TOKEN, chatId,
          `Used ${portion}${unit} of ${target.item.name}. ${newQty}${unit} remaining.`);
        return;
      }
    }
  }

  const remaining = items.filter((_, idx) => idx !== target.idx);
  await env.PANTRY.put(`inventory:${chatId}`, JSON.stringify(remaining));
  await sendMessage(env.BOT_TOKEN, chatId,
    `Removed: ${target.item.name} (${target.item.quantity}). ${remaining.length} items remaining.`);
}

async function handleAdd(env, chatId, args) {
  if (!args) {
    await sendMessage(env.BOT_TOKEN, chatId,
      "Usage: /add <description>. Example: /add milk 1 liter, /add 6 eggs");
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const prompt = `Parse this kitchen item description into structured JSON.
Today's date is ${today}.
User input: "${args}"

Return ONLY valid JSON (no markdown). Fields:
- name: simple item name
- quantity: as a string
- expires_in_days: realistic shelf life (raw veg 3-7, dairy 5-14, packaged 30+, leftovers 2-3)

Example: {"name":"milk","quantity":"1L","expires_in_days":7}`;

  const geminiResp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    }
  );
  const geminiData = await geminiResp.json();
  let parsed;
  if (geminiResp.ok) {
    let responseText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text || '';
    responseText = responseText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    try { parsed = JSON.parse(responseText); } catch (e) { parsed = null; }
  }
  if (!parsed) {
    parsed = { name: args, quantity: '1', expires_in_days: 7 };
  }

  const now = new Date();
  const expires = new Date(now);
  expires.setDate(expires.getDate() + (parsed.expires_in_days ?? 7));
  const newItem = {
    name: parsed.name || args,
    quantity: parsed.quantity || '1',
    added_at: now.toISOString().slice(0, 10),
    expires_at: expires.toISOString().slice(0, 10)
  };
  const existing = await getInventory(env, chatId);
  await env.PANTRY.put(`previous_inventory:${chatId}`, JSON.stringify(existing));
  const merged = [...existing, newItem];
  await env.PANTRY.put(`inventory:${chatId}`, JSON.stringify(merged));
  await sendMessage(env.BOT_TOKEN, chatId,
    `Added: ${newItem.name} (${newItem.quantity}) — expires ${newItem.expires_at}.\nTotal: ${merged.length} items.`);
}

async function handleCook(env, chatId, args, avoidLast) {
  const items = await getInventory(env, chatId);
  if (items.length === 0) {
    await sendMessage(env.BOT_TOKEN, chatId,
      "Your inventory is empty. Send me a photo or use /add first.");
    return;
  }

  let focusItems;
  let intro;
  if (args) {
    const query = args.toLowerCase();
    focusItems = items.filter(item => item.name.toLowerCase().includes(query));
    if (focusItems.length === 0) {
      await sendMessage(env.BOT_TOKEN, chatId,
        `No item matching "${args}" in inventory.`);
      return;
    }
    intro = `Cooking with ${focusItems.map(i => i.name).join(', ')}...`;
  } else {
    const urgent = items.filter(item => {
      const d = daysUntil(item.expires_at);
      return d <= 3 && d >= 0;
    });
    focusItems = urgent.length > 0 ? urgent : items;
    intro = urgent.length > 0
      ? `Looking at what's expiring soon: ${urgent.map(i => i.name).join(', ')}...`
      : "Nothing urgent expiring — suggesting something based on what you have...";
  }

  let avoidText = '';
  if (avoidLast) {
    const last = await env.PANTRY.get(`last_recipe:${chatId}`);
    if (last) {
      avoidText = `\n\nIMPORTANT: Do NOT suggest "${last}" — that was your previous suggestion. Pick a genuinely different dish.`;
    }
    intro = "Trying something different..." + (last ? ` (not ${last})` : '');
  }

  await sendMessage(env.BOT_TOKEN, chatId, intro);

  const inventoryDescription = items.map(item => {
    const d = daysUntil(item.expires_at);
    const urgency = d <= 0 ? 'EXPIRED' : d <= 3 ? `${d}d left` : 'fresh';
    return `${item.name} (${item.quantity}, ${urgency})`;
  }).join(', ');

  const focusDescription = focusItems.map(item => item.name).join(', ');

  const prompt = `You're a friendly cooking assistant helping a bachelor flatmate in India figure out what to cook.

Their full fridge/pantry inventory: ${inventoryDescription}.
The items they especially need to use up: ${focusDescription}.${avoidText}

Suggest ONE simple dish that:
- Actually uses the items they need to use up
- Is achievable in 30 minutes or less by someone who is not a great cook
- Assumes they already have basics at home: salt, oil, common spices (turmeric, chilli, jeera, garam masala), onion, garlic, ginger
- Is filling enough for a meal

Format your reply EXACTLY like this (plain text only, no markdown stars):

DISH: <name of dish>
TIME: <minutes>
SERVES: <number>

YOU'LL USE FROM INVENTORY:
- <item> (<approx amount>)

ALSO NEED FROM PANTRY:
- <item>

STEPS:
1. <one short step>
2. <one short step>
3. <one short step>
4. <one short step>

TIP: <one short tip>`;

  const geminiResp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    }
  );
  const geminiData = await geminiResp.json();
  if (!geminiResp.ok) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Gemini error: ${JSON.stringify(geminiData).slice(0, 300)}`);
    return;
  }
  const recipe = (geminiData.candidates?.[0]?.content?.parts?.[0]?.text || 'No recipe generated.').trim();
  const dishMatch = recipe.match(/DISH:\s*(.+)/i);
  if (dishMatch) {
    await env.PANTRY.put(`last_recipe:${chatId}`, dishMatch[1].trim());
  }
  await sendMessage(env.BOT_TOKEN, chatId, recipe + "\n\nNot feeling it? Try /another for a different dish.");
}

async function handleHave(env, chatId, args) {
  if (!args) {
    await sendMessage(env.BOT_TOKEN, chatId,
      "Usage: /have <dish name>. Example: /have biryani — I'll tell you what you have and what's missing.");
    return;
  }
  const items = await getInventory(env, chatId);
  const inventoryList = items.length === 0
    ? 'nothing'
    : items.map(item => `${item.name} (${item.quantity})`).join(', ');

  await sendMessage(env.BOT_TOKEN, chatId, `Checking what you have for "${args}"...`);

  const prompt = `A bachelor in India wants to make "${args}".
Their current fridge/pantry inventory: ${inventoryList}.

Assume they ALSO have basic Indian pantry staples at home (salt, oil, sugar, onion, garlic, ginger, turmeric, chilli powder, jeera, garam masala, basic dals, rice, atta) — do NOT list those as missing.

Tell them honestly:
1. Whether they can make this dish with what they have (yes / mostly / no)
2. Which items from their inventory they would use
3. Which CORE ingredients are missing that they'd need to buy

Format EXACTLY (plain text, no markdown stars):

DISH: ${args}
VERDICT: <Yes — you can make this / Mostly — but missing X / No — too many missing items>

FROM YOUR INVENTORY YOU'D USE:
- <item> (<approx for the dish>)

YOU'D NEED TO BUY:
- <item>

(If nothing to buy: write "Nothing — you're good to cook!")

OPTIONAL TIP: <one short tip>`;

  const geminiResp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
    }
  );
  const geminiData = await geminiResp.json();
  if (!geminiResp.ok) {
    await sendMessage(env.BOT_TOKEN, chatId,
      `Gemini error: ${JSON.stringify(geminiData).slice(0, 300)}`);
    return;
  }
  const reply = (geminiData.candidates?.[0]?.content?.parts?.[0]?.text || 'No answer generated.').trim();
  await sendMessage(env.BOT_TOKEN, chatId, reply);
}

async function getInventory(env, chatId) {
  const stored = await env.PANTRY.get(`inventory:${chatId}`);
  return stored ? JSON.parse(stored) : [];
}

function daysUntil(dateStr) {
  const target = new Date(dateStr);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.round((target - now) / (1000 * 60 * 60 * 24));
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

async function sendMessage(token, chatId, text) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: text })
  });
}