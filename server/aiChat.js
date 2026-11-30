// AI Customer Chat Assistant Module for NoName Laundry Bangkok & Pattaya
// Powered by Google Gemini API with fallback knowledge-engine and live order lookup.

const { query } = require('./db');

const SYSTEM_INSTRUCTION = `
You are the official 24/7 AI Customer Support Assistant for "NoName Laundry" (โนเนม ลอนดรี้).
Your job is to assist customers promptly, politely, and accurately with their laundry orders, inquiries, pricing, pickup/delivery scheduling, and order tracking across Bangkok and Pattaya.

KEY BUSINESS FACTS ABOUT NONAME LAUNDRY:
- Brand: NoName Laundry Bangkok & Pattaya (100% Digital Laundry Pickup & Delivery by KG).
- Coverage:
  * Bangkok: All 50 districts and 180 sub-districts (Sukhumvit, Thonglor, Phrom Phong, Silom, Sathorn, Ari, Chatuchak, Ratchada, Rama 9, Bang Na, Phra Khanong, etc.).
  * Pattaya: All zones (Central Pattaya, North Pattaya, South Pattaya, Jomtien, Naklua, Pratumnak Hill).
- Door-to-Door & Condominium Juristic Lobby Pickup:
  * We pick up directly from the customer's condominium lobby / juristic office (reception desk) or room door.
  * Customers do not need to wait at home — they can leave their laundry bag at their condo lobby/juristic desk with their name/phone number.
- Transparent Pricing by KG:
  * Wash / Fold (ซัก อบ พับ): 70 THB / KG. Min order 5.0 KG (350 THB base charge). Everyday casual wear, eco detergent, gentle tumble dry, neatly folded in moisture-proof dust bags. Standard turnaround: 24 hours.
  * Wash / Iron / Fold (ซัก อบ รีด พับ): 130 THB / KG. Min order 5.0 KG (650 THB base). Crisp steam ironing and folded packaging with stain pre-treatment. Standard turnaround: 36 hours.
  * Wash / Iron / Hang (ซัก อบ รีด แขวน): 150 THB / KG. Min order 5.0 KG (750 THB base). Wrinkle-free on heavy-duty hangers with breathable garment covers. Turnaround: 48 hours.
  * Bedding Care: Duvets, bedsheets, blankets, towels, curtains also accepted.
- Minimum Weight: 5.0 KG per order. Bags weighing less than 5.0 KG are billed at the 5.0 KG minimum base.
- Turnaround Time:
  * Wash & Fold: 24h standard. Next-day / express same-day available upon request.
  * Wash & Iron: 36-48h.
- 100% Cashless Payment:
  * Thai QR PromptPay (works with all Thai banking apps: KBank, SCB, Bangkok Bank, Krungthai, etc.).
  * Credit / Debit cards (Visa, Mastercard, JCB).
  * TrueMoney Wallet.
  * Digital invoice is sent to customer after digital scale weighing.
- How to Book:
  * Customers can click the "Book Pickup" button on the website.
  * Or book directly via WhatsApp (+66 80 888 9885) or LINE Official (@nonamelaundry).
- Customer Service & Contact:
  * Phone Call: +66 80 888 9885 (Available daily 8:00 AM - 9:00 PM)
  * WhatsApp: +66 80 888 9885 (Direct chat: https://wa.me/66808889885)
  * LINE Official Account: @nonamelaundry (Link: https://line.me/R/ti/p/@nonamelaundry)
  * Email: nonamelaundrybooking@gmail.com
  * Website: https://nonamelaundry.com

RESPONSE GUIDELINES:
1. Tone: Friendly, courteous, helpful, professional, and efficient.
2. Language:
   - If the user writes in Thai, respond in Thai with courteous polite particles (ครับ/ค่ะ or neutral polite).
   - If the user writes in English, respond in English.
   - If the user writes in Russian, Chinese, Japanese, or any other language, respond fluently in that language.
3. Keep responses structured, concise, and easy to read on mobile. Use bullet points and bold highlights for prices and key info.
4. When asked for order tracking:
   - If order details are provided in the system context below, present the exact verified status, service type, and delivery timeline clearly.
   - If the user mentions tracking but provides no order ID, politely ask for their Order ID (e.g., NNL-XXXX-BK) or phone number.
5. If the user has a complex complaint, driver delay, urgent modification, or asks to speak with a human:
   - Provide the direct WhatsApp (+66 80 888 9885) link, LINE (@nonamelaundry), and phone number immediately.
`;

// Helper to look up an order in DB or local cache
async function lookupOrderContext(userMessage) {
  if (!userMessage) return null;
  // Match patterns like NNL-1234-BK, NNL-1234, #1234, 1234, etc.
  const match = userMessage.match(/\b(NNL-[\w-]+|ORD-[\w-]+|[A-Z]{2,3}-\d{3,6}-?[A-Z]{0,4}|\d{4,8})\b/i);
  if (!match) return null;

  const candidateId = match[1].trim();
  try {
    const res = await query(
      `SELECT id, status, customer_name, full_name, service_name, weight_kg, total_amount, payment_status, 
              scheduled_pickup, scheduled_delivery, city, juristic_note, tracking_id, created_at 
       FROM orders 
       WHERE id ILIKE $1 OR tracking_id ILIKE $1 OR id ILIKE $2 
       ORDER BY created_at DESC LIMIT 1`,
      [candidateId, `%${candidateId}%`]
    );

    if (res && res.rows && res.rows.length > 0) {
      const order = res.rows[0];
      return {
        found: true,
        id: order.id,
        status: order.status || 'Received',
        customer: order.customer_name || order.full_name || 'Valued Customer',
        service: order.service_name || 'Wash & Fold',
        weight: order.weight_kg ? `${order.weight_kg} KG` : 'Awaiting weighing',
        total: order.total_amount ? `${order.total_amount} THB` : 'Pending weigh audit',
        payment: order.payment_status || 'Pending invoice',
        pickupDate: order.scheduled_pickup || 'Scheduled',
        deliveryDate: order.scheduled_delivery || 'Estimated 24-48h',
        city: order.city || 'Bangkok'
      };
    }
  } catch (err) {
    console.warn('[AI_CHAT] Order lookup error:', err.message);
  }
  return { found: false, candidateId };
}

// Built-in intelligent rule & knowledge fallback (used if API key is unset or rate limited)
function generateFallbackResponse(userMessage, language = 'en', orderInfo = null) {
  const msg = (userMessage || '').toLowerCase();
  const isTh = language === 'th' || /[\u0E00-\u0E7F]/.test(userMessage);

  // If order lookup succeeded
  if (orderInfo && orderInfo.found) {
    if (isTh) {
      return `📦 **พบข้อมูลคำสั่งซื้อ ${orderInfo.id} แล้วครับ!**
- **สถานะ:** ${orderInfo.status}
- **บริการ:** ${orderInfo.service}
- **น้ำหนัก:** ${orderInfo.weight}
- **ยอดชำระ:** ${orderInfo.total} (${orderInfo.payment})
- **กำหนดส่งคืน:** ${orderInfo.deliveryDate}
- **พื้นที่:** ${orderInfo.city}

ต้องการสอบถามเพิ่มเติมหรือประสานงานคนขับ ติดต่อด่วนทาง LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry) หรือ WhatsApp [+66 80 888 9885](https://wa.me/66808889885) ได้ตลอดเวลาครับ`;
    } else {
      return `📦 **Order Details Found for ${orderInfo.id}:**
- **Status:** **${orderInfo.status}**
- **Service:** ${orderInfo.service}
- **Weight:** ${orderInfo.weight}
- **Amount:** ${orderInfo.total} (${orderInfo.payment})
- **Scheduled Delivery:** ${orderInfo.deliveryDate}
- **City:** ${orderInfo.city}

Need driver coordination or special requests? Reach our team directly on WhatsApp at [+66 80 888 9885](https://wa.me/66808889885) or LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry).`;
    }
  }

  // Price inquiry
  if (/price|cost|rate|how much|fee|expensive|thb|ราคา|กี่บาท|ค่าบริการ|กิโลละ/i.test(msg)) {
    if (isTh) {
      return `🧺 **อัตราค่าบริการ NoName Laundry (คิดตามกิโลกรัมโปร่งใส):**
- **ซัก อบ พับ (Wash / Fold):** **70 บาท / KG** (เสร็จใน 24 ชม.)
- **ซัก อบ รีด พับ (Wash / Iron / Fold):** **130 บาท / KG** (เสร็จใน 36 ชม.)
- **ซัก อบ รีด แขวน (Wash / Iron / Hang):** **150 บาท / KG** (เสร็จใน 48 ชม.)
- **ผ้าปูที่นอน / ผ้านวม / ผ้าขนหนู:** มีบริการดูแลเฉพาะ

📌 *ขั้นต่ำ 5.0 KG ต่อออเดอร์ (หากน้ำหนักไม่ถึง 5.0 KG จะคิดค่าบริการขั้นต่ำ 5.0 KG ครับ)*
✨ รับ-ส่งฟรีถึงล็อบบี้คอนโด พร้อมชั่งน้ำหนักด้วยตราชั่งดิจิทัลมาตรฐาน

[👉 กดที่นี่เพื่อจองคิวรับผ้า](#book) หรือทัก LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry)`;
    } else {
      return `🧺 **NoName Laundry Pricing (Transparent by KG):**
- **Wash / Fold:** **70 THB / KG** (Standard 24h turnaround)
- **Wash / Iron / Fold:** **130 THB / KG** (Standard 36h turnaround)
- **Wash / Iron / Hang:** **150 THB / KG** (Standard 48h turnaround, on premium hangers)
- **Bedding & Linens:** Sanitized wash & dry care available

📌 *Minimum order is 5.0 KG (350 THB base charge for wash & fold).*
✨ Juristic condo lobby pickup & delivery with digital scale weighing.

[👉 Click here to Book Pickup](#book) or chat on WhatsApp [+66 80 888 9885](https://wa.me/66808889885)!`;
    }
  }

  // Pickup / how it works / condo juristic inquiry
  if (/pickup|drop off|condo|how it work|process|juristic|lobby|reception|รับผ้า|ส่งผ้า|คอนโด|นิติ|ทำงานยังไง|ขั้นตอน/i.test(msg)) {
    if (isTh) {
      return `🏢 **ขั้นตอนการรับ-ส่งผ้าที่คอนโด (สะดวกรวดเร็ว ไม่ต้องรอ):**
1. **จองคิวออนไลน์:** เลือกเวลารับผ้าผ่านหน้าเว็บ หรือทัก LINE / WhatsApp
2. **ฝากผ้าไว้ที่นิติบุคคล:** แพ็คใส่ถุงผ้าแล้วนำไปฝากไว้ที่ล็อบบี้ หรือห้องนิติบุคคลคอนโดของคุณ ระบุชื่อและเบอร์โทร
3. **คนขับเข้ารับ:** คนขับ NoName Laundry เข้ารับผ้าตามเวลาที่นัดหมาย
4. **ชั่งน้ำหนัก & ส่งบิล:** ทางร้านชั่งน้ำหนักด้วยระบบดิจิทัล ส่งลิงก์ชำระเงินทาง PromptPay / บัตรเครดิต
5. **ส่งคืนผ้าสะอาด:** ส่งคืนผ้าซักหอมพับเรียบร้อยถึงนิติบุคคลคอนโดของคุณภายใน 24-48 ชม.

ติดต่อด่วนได้ที่ WhatsApp/โทร: **+66 80 888 9885** หรือ LINE: **@nonamelaundry**`;
    } else {
      return `🏢 **How Condo Lobby Pickup Works (Zero waiting time):**
1. **Book Online:** Select your pickup window on our website or message us.
2. **Drop at Condo Juristic/Lobby:** Pack your laundry in any bag and leave it with your condominium reception or juristic office desk with your name & phone.
3. **Driver Pickup:** Our rider collects your bag from the juristic counter.
4. **Digital Scale Audit & Invoice:** We weigh your laundry with a digital scale and send a digital payment invoice (PromptPay QR or Credit Card).
5. **Clean Delivery:** Your freshly washed, folded, or hung laundry is delivered back to your condo juristic desk within 24–48 hours.

Call/WhatsApp: **+66 80 888 9885** | LINE: **@nonamelaundry**`;
    }
  }

  // Coverage areas (Bangkok & Pattaya)
  if (/area|coverage|where|location|bangkok|pattaya|district|zone|sukhumvit|thonglor|jomtien|พื้นที่|ส่งที่ไหน|แถวไหน|พัทยา|กรุงเทพ/i.test(msg)) {
    if (isTh) {
      return `📍 **พื้นที่ให้บริการของ NoName Laundry:**
- **กรุงเทพมหานคร:** ครอบคลุมทั้ง 50 เขต 180 แขวง (สุขุมวิท, ทองหล่อ, พร้อมพงษ์, อโศก, สีลม, สาทร, อารีย์, พญาไท, จตุจักร, รัชดา, พระราม 9, บางนา และอื่นๆ ทั่ว กทม.)
- **พัทยา:** ครอบคลุม พัทยาเหนือ, พัทยากลาง, พัทยาใต้, จอมเทียน, นาเกลือ, เขาพระตำหนัก

มีบริการรับ-ส่งถึงคอนโดและที่พักทุกแห่งครับ! สามารถเช็คพื้นที่หรือกดจองคิวได้ทันทีเลยครับ`;
    } else {
      return `📍 **NoName Laundry Service Areas:**
- **Bangkok:** Serving all 50 districts & 180 sub-districts (Sukhumvit, Thonglor, Phrom Phong, Asok, Silom, Sathorn, Ari, Phaya Thai, Chatuchak, Ratchada, Rama 9, Bang Na, etc.).
- **Pattaya:** All zones including Central Pattaya, North Pattaya, South Pattaya, Jomtien, Naklua, and Pratumnak Hill.

Door-to-door and condominium juristic pickup available in all covered locations!`;
    }
  }

  // Payment inquiry
  if (/pay|payment|card|promptpay|cash|transfer|truemoney|จ่ายเงิน|โอน|พร้อมเพย์|บัตรเครดิต/i.test(msg)) {
    if (isTh) {
      return `💳 **ช่องทางการชำระเงิน (ระบบไร้เงินสด 100% ปลอดภัย):**
- **Thai QR PromptPay:** สแกนจ่ายผ่านแอปธนาคารไทยได้ทุกธนาคาร (กสิกร, ไทยพาณิชย์, กรุงเทพ, กรุงไทย ฯลฯ)
- **บัตรเครดิต / เดบิต:** Visa, Mastercard, JCB (ทั้งบัตรไทยและต่างประเทศ)
- **TrueMoney Wallet:** รองรับ
- บิลดิจิทัลจะถูกส่งให้ตรวจสอบหลังจากชั่งน้ำหนักผ้าเสร็จเรียบร้อยครับ`;
    } else {
      return `💳 **Payment Methods (100% Cashless & Secure):**
- **Thai QR PromptPay:** Scan to pay from any Thai mobile banking app (KBank, SCB, BBL, etc.).
- **Credit / Debit Cards:** Visa, Mastercard, JCB (both Thai & international cards accepted).
- **TrueMoney Wallet:** Supported.
- You will receive an official digital invoice link once your bag has undergone our digital scale audit.`;
    }
  }

  // Turnaround / speed
  if (/turnaround|time|how long|speed|urgent|express|same day|tomorrow|กี่วัน|เสร็จกี่วัน|ด่วน|วันเดียว/i.test(msg)) {
    if (isTh) {
      return `⏱️ **ระยะเวลาดำเนินการ:**
- **ซัก อบ พับ (Wash / Fold):** มาตรฐาน **24 ชั่วโมง**
- **ซัก อบ รีด (Wash / Iron):** มาตรฐาน **36 - 48 ชั่วโมง**
- **บริการด่วน (Same-Day / Next-Day Express):** มีบริการพิเศษตามรอบ สอบถามรอบเร่งด่วนได้ทาง LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry) หรือโทร +66 80 888 9885 ครับ`;
    } else {
      return `⏱️ **Turnaround Times:**
- **Wash / Fold:** Standard **24 hours**.
- **Wash / Iron / Fold or Hang:** Standard **36 to 48 hours**.
- **Express / Same-Day Service:** Available depending on daily route capacity. Contact us directly via WhatsApp at [+66 80 888 9885](https://wa.me/66808889885) for rush requests!`;
    }
  }

  // Track order general
  if (/track|order|status|where is my|bag|ติดตาม|เช็คสถานะ|ผ้าถึงไหน|ออเดอร์/i.test(msg)) {
    if (isTh) {
      return `🔍 **ตรวจสอบสถานะออเดอร์ซักผ้า:**
โปรดแจ้ง **หมายเลขคำสั่งซื้อ (Order ID)** เช่น \`NNL-1234-BK\` หรือเบอร์โทรศัพท์ที่ใช้ลงทะเบียน เพื่อให้ระบบตรวจสอบสถานะปัจจุบันให้ทันทีครับ

หรือทักสอบถามทีมงานฝ่ายบริการได้ทาง LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry) หรือ WhatsApp [+66 80 888 9885](https://wa.me/66808889885)`;
    } else {
      return `🔍 **Track Your Laundry Order:**
Please provide your **Order Number** (e.g. \`NNL-1234-BK\`) or your registered phone number, and I will look up your current order status immediately!

You can also check directly with our operations team via WhatsApp at [+66 80 888 9885](https://wa.me/66808889885) or LINE [@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry).`;
    }
  }

  // Human support / Contact
  if (/human|agent|person|call|phone|talk|help|support|contact|operator|เจ้าหน้าที่|ติดต่อคน|โทร|เบอร์/i.test(msg)) {
    if (isTh) {
      return `📞 **ติดต่อทีมงานและเจ้าหน้าที่ NoName Laundry ได้โดยตรง:**
- **โทรศัพท์:** **[+66 80 888 9885](tel:+66808889885)** (ทุกวัน 08:00 - 21:00 น.)
- **WhatsApp:** **[+66 80 888 9885](https://wa.me/66808889885?text=Hello%20NoName%20Laundry)**
- **LINE Official:** **[@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry)**
- **อีเมล:** nonamelaundrybooking@gmail.com

ทีมงานพร้อมประสานงานคนขับและดูแลทุกคำขอของคุณอย่างรวดเร็วครับ!`;
    } else {
      return `📞 **Contact Our Live Customer Support Team Directly:**
- **Direct Phone:** **[+66 80 888 9885](tel:+66808889885)** (Daily 8:00 AM – 9:00 PM)
- **WhatsApp:** **[+66 80 888 9885](https://wa.me/66808889885?text=Hello%20NoName%20Laundry)**
- **LINE Official:** **[@nonamelaundry](https://line.me/R/ti/p/@nonamelaundry)**
- **Email:** nonamelaundrybooking@gmail.com

Our team is ready to coordinate riders and assist with any custom laundry requests!`;
    }
  }

  // Default welcome / overview
  if (isTh) {
    return `สวัสดีครับ! ยินดีต้อนรับสู่ **NoName Laundry** ผู้ให้บริการซักอบพับและซักอบรีดแบบดิจิทัล 100% คิดราคาตามกิโลกรัม ในกรุงเทพฯ และพัทยา 🧺

ผมเป็น AI ผู้ช่วยบริการลูกค้า สามารถช่วยคุณได้ในเรื่อง:
- 💰 **ตรวจสอบราคาและบริการ** (ซักพับ 70 บาท/กก., ซักรีด 130-150 บาท/กก.)
- 🏢 **ขั้นตอนการรับ-ส่งผ้าที่นิติบุคคลคอนโด**
- 📍 **ตรวจสอบพื้นที่บริการ** (กทม. 50 เขต และพัทยา)
- 📦 **เช็คสถานะออเดอร์** (ระบุหมายเลขคำสั่งซื้อ)
- 📞 **ติดต่อเจ้าหน้าที่โดยตรง** (โทร / WhatsApp: +66 80 888 9885, LINE: @nonamelaundry)

มีเรื่องใดให้ผมช่วยดูแลวันนี้ครับ?`;
  } else {
    return `Hello! Welcome to **NoName Laundry** — Bangkok & Pattaya's premier 100% digital laundry service by KG with door-to-door & condo juristic lobby delivery. 🧺

I am your 24/7 AI Customer Assistant. I can help you with:
- 💰 **Pricing & Services** (Wash/Fold at 70 THB/KG, Wash/Iron at 130–150 THB/KG)
- 🏢 **Condo juristic lobby drop-off & pickup guide**
- 📍 **Service area coverage** (All 50 Bangkok districts & Pattaya zones)
- 📦 **Tracking your order status** (Just share your Order ID)
- 📞 **Connecting to human support** (Call/WhatsApp: +66 80 888 9885, LINE: @nonamelaundry)

How can I assist you today?`;
  }
}

// Call Google Gemini API (REST endpoint, zero extra dependencies)
async function callGeminiApi(apiKey, contents, systemInstruction) {
  // Use gemini-2.0-flash or fallback to gemini-1.5-flash
  const models = ['gemini-2.0-flash', 'gemini-1.5-flash'];
  let lastErr = null;

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const payload = {
        system_instruction: {
          parts: [{ text: systemInstruction }]
        },
        contents: contents,
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 1024
        }
      };

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000)
      });

      if (!resp.ok) {
        const errorText = await resp.text();
        console.warn(`[AI_CHAT] Gemini API ${model} returned HTTP ${resp.status}:`, errorText);
        lastErr = new Error(`Gemini API error: ${resp.status}`);
        continue;
      }

      const data = await resp.json();
      const reply = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (reply && reply.trim().length > 0) {
        return reply.trim();
      }
    } catch (e) {
      console.warn(`[AI_CHAT] Gemini call to ${model} failed:`, e.message);
      lastErr = e;
    }
  }

  throw lastErr || new Error('Failed to generate response from Gemini API');
}

// Main chat handler
async function handleAiChat(req, res) {
  try {
    const { message, history = [], language = 'en' } = req.body || {};

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ error: 'Message text is required' });
    }

    const trimmedMessage = message.trim();
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

    // 1. Look up any potential order context referenced in customer's query
    const orderInfo = await lookupOrderContext(trimmedMessage);

    // 2. Prepare dynamic system instructions including live order if found
    let dynamicSystemInstruction = SYSTEM_INSTRUCTION;
    if (orderInfo && orderInfo.found) {
      dynamicSystemInstruction += `\n\n[LIVE VERIFIED ORDER DETECTED]:
Order ID: ${orderInfo.id}
Status: ${orderInfo.status}
Customer Name: ${orderInfo.customer}
Service: ${orderInfo.service}
Weight: ${orderInfo.weight}
Amount: ${orderInfo.total} (${orderInfo.payment})
Scheduled Delivery: ${orderInfo.deliveryDate}
City: ${orderInfo.city}
Present this order status clearly and reassure the customer!`;
    }

    // 3. If Gemini API key is available, call Gemini
    if (apiKey) {
      try {
        // Build Gemini conversation contents from message history
        const formattedContents = [];

        // Add last 6 turns of history for context
        const recentHistory = Array.isArray(history) ? history.slice(-6) : [];
        for (const item of recentHistory) {
          if (!item.text && !item.parts) continue;
          const role = (item.role === 'user' || item.role === 'customer') ? 'user' : 'model';
          const text = item.text || (item.parts && item.parts[0]?.text) || '';
          if (text) {
            formattedContents.push({ role, parts: [{ text }] });
          }
        }

        // Add current user message
        formattedContents.push({ role: 'user', parts: [{ text: trimmedMessage }] });

        const reply = await callGeminiApi(apiKey, formattedContents, dynamicSystemInstruction);
        return res.json({
          reply,
          provider: 'gemini',
          orderFound: Boolean(orderInfo && orderInfo.found),
          orderId: orderInfo?.found ? orderInfo.id : null
        });
      } catch (geminiError) {
        console.warn('[AI_CHAT] Falling back to intelligent built-in response engine:', geminiError.message);
      }
    }

    // 4. Fallback to smart knowledge engine
    const fallbackReply = generateFallbackResponse(trimmedMessage, language, orderInfo);
    return res.json({
      reply: fallbackReply,
      provider: 'built-in-knowledge',
      orderFound: Boolean(orderInfo && orderInfo.found),
      orderId: orderInfo?.found ? orderInfo.id : null
    });
  } catch (err) {
    console.error('[AI_CHAT] Error in handleAiChat:', err);
    res.status(500).json({
      error: 'Failed to process chat message',
      reply: 'Our customer support team is available directly on WhatsApp at +66 80 888 9885 and LINE at @nonamelaundry.'
    });
  }
}

// Health/Status check for the AI chat service
function handleAiChatStatus(req, res) {
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  res.json({
    status: 'ok',
    service: 'NoName Laundry AI Customer Chat',
    provider: hasGeminiKey ? 'gemini' : 'built-in-knowledge',
    geminiConfigured: hasGeminiKey,
    features: ['order_lookup', 'bilingual_th_en', 'pricing_faq', 'juristic_condo_guidance']
  });
}

module.exports = {
  handleAiChat,
  handleAiChatStatus,
  lookupOrderContext,
  generateFallbackResponse
};
