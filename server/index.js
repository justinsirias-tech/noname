require('dotenv').config();
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const cors = require('cors');
const { query } = require('./db');
const { hashPassword, verifyPassword, createSession, getSession, deleteSession, requireAdminAuth } = require('./auth');
const { createTlsProxyRouter, callTlsApi, TLS_API_URL, TLS_BRAND } = require('./tlsProxy');
const {
  NONAME_TLS_CATEGORY,
  NONAME_TLS_PRICELIST_ID,
  expandNonameServiceForTls,
  syncServicesToTlsCloud,
  syncCustomerToTlsCloud,
  deleteCustomerFromTlsCloud,
  syncOrderToTlsCloud,
  deleteOrderFromTlsCloud,
  pullTlsCustomersToNoname,
  pullTlsJobsToNoname,
  pushExistingNonameDataToTlsCloud,
  startTlsCloudRealtimeListener
} = require('./tlsCloudSync');
const { sendBookingConfirmationEmail, sendConfirmedBillingEmail, sendOfficialReceiptEmail, sendBookingNotificationEmail, verifySmtpConnection, resetTransporter } = require('./mailer');
const { handleAiChat, handleAiChatStatus } = require('./aiChat');
let defaultDeliveryZones = [];
try {
  const deliveryData = require('./deliveryZonesData.json');
  defaultDeliveryZones = deliveryData.defaultDeliveryZones || [];
} catch (e) {
  console.warn('[SERVER] Could not load deliveryZonesData.json:', e.message);
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use((req, res, next) => {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (!/\bgzip\b/.test(acceptEncoding) || req.method === 'HEAD') return next();
  const origSend = res.send.bind(res);
  res.send = function (body) {
    if (res.headersSent || !body || res.getHeader('Content-Encoding')) return origSend(body);
    const contentType = String(res.getHeader('Content-Type') || '');
    if (/text\/|javascript|json|xml|svg/i.test(contentType)) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      if (buf.length > 1024) {
        try {
          const compressed = zlib.gzipSync(buf, { level: zlib.constants.Z_BEST_SPEED });
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.removeHeader('Content-Length');
          return origSend(compressed);
        } catch (e) {}
      }
    }
    return origSend(body);
  };
  next();
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Shared initial default services
let initialServices = [
  {
    id: 'wash_fold',
    categoryId: 'laundry_by_weight',
    name: 'Wash / Fold',
    nameTh: 'ซัก อบ พับ',
    description: 'Everyday casual wear washed with premium detergent and neatly folded.',
    unit: 'KG',
    pricingType: 'weight',
    stdPrice: 70,
    nextPrice: 100,
    samePrice: 200,
    sameAvail: true,
    minWeight: 5.0,
    turnaround: 24,
    popular: true,
    features: ['Eco-friendly detergent', 'Gentle tumble drying', 'Neat compact folding', 'Moisture-proof dust bags']
  },
  {
    id: 'wash_iron_fold',
    categoryId: 'laundry_by_weight',
    name: 'Wash / Iron / Fold',
    nameTh: 'ซัก อบ รีด พับ',
    description: 'Crisp steam ironing and folded packaging.',
    unit: 'KG',
    pricingType: 'weight',
    stdPrice: 130,
    nextPrice: 150,
    samePrice: 300,
    sameAvail: true,
    minWeight: 5.0,
    turnaround: 36,
    popular: false,
    features: ['Stain pre-treatment', 'Fabric conditioning', 'Steam ironing', 'Clear protective packaging']
  },
  {
    id: 'wash_iron_hang',
    categoryId: 'laundry_by_weight',
    name: 'Wash / Iron / Hang',
    nameTh: 'ซัก อบ รีด แขวน',
    description: 'Perfect for business suits, formal button-downs, evening dresses, and delicate linen blouses returned wrinkle-free on high-grade hangers.',
    unit: 'KG',
    pricingType: 'weight',
    stdPrice: 150,
    nextPrice: 170,
    samePrice: 340,
    sameAvail: true,
    minWeight: 5.0,
    turnaround: 48,
    popular: false,
    features: ['Delicate temperature-controlled wash', 'Hand steam pressing', 'Heavy-duty hangers included', 'Breathable garment cover']
  }
];

// Ensure PostgreSQL schema has reconciliation columns, categories and linens
async function ensureDatabaseSchema() {
  try {
    await query(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciliation_status VARCHAR(64) DEFAULT 'UNRECONCILED';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciled_at TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciled_by VARCHAR(128);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciliation_notes TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS bank_account_ref VARCHAR(128);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id VARCHAR(64);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS postal_code VARCHAR(16) DEFAULT '10110';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC DEFAULT 0;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS quantity NUMERIC DEFAULT 1;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS unit VARCHAR(32) DEFAULT 'KG';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS category_id VARCHAR(64) DEFAULT 'laundry_by_weight';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS first_name VARCHAR(128);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_name VARCHAR(128);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_fee NUMERIC;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS net_payout NUMERIC;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS deposit_bank_ref VARCHAR(128);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_sent_at TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_channel VARCHAR(50);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS city VARCHAR(64) DEFAULT 'Bangkok';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS subdistrict VARCHAR(255) DEFAULT '';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS items JSONB DEFAULT '[]'::jsonb;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_rider VARCHAR(128);

      CREATE TABLE IF NOT EXISTS customers (
        id VARCHAR(64) PRIMARY KEY,
        first_name VARCHAR(128),
        last_name VARCHAR(128),
        full_name VARCHAR(255) NOT NULL,
        nick_name VARCHAR(128),
        gender VARCHAR(32) DEFAULT 'Rather not say',
        date_of_birth VARCHAR(64),
        mobile_number VARCHAR(64) NOT NULL,
        is_whatsapp BOOLEAN DEFAULT TRUE,
        secondary_mobile VARCHAR(64),
        is_secondary_whatsapp BOOLEAN DEFAULT FALSE,
        email VARCHAR(255),
        line_id VARCHAR(128),
        pin_code VARCHAR(16) DEFAULT '123456',
        is_verified BOOLEAN DEFAULT FALSE,
        verified_via VARCHAR(32),
        tier VARCHAR(32) DEFAULT 'Regular',
        notes TEXT,
        company_tax JSONB DEFAULT '{}'::jsonb,
        addresses JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE customers ADD COLUMN IF NOT EXISTS first_name VARCHAR(128);
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_name VARCHAR(128);
      ALTER TABLE services ADD COLUMN IF NOT EXISTS category_id VARCHAR(64) DEFAULT 'laundry_by_weight';
      ALTER TABLE services ADD COLUMN IF NOT EXISTS pricing_type VARCHAR(32) DEFAULT 'weight';

      CREATE TABLE IF NOT EXISTS admin_users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(128) UNIQUE,
        email VARCHAR(255),
        full_name VARCHAR(255),
        phone VARCHAR(64),
        role VARCHAR(64) DEFAULT 'staff',
        status VARCHAR(32) DEFAULT 'active',
        password_hash VARCHAR(255),
        salt VARCHAR(255),
        permissions JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS full_name VARCHAR(255);
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS phone VARCHAR(64);
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS status VARCHAR(32) DEFAULT 'active';
      ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '[]'::jsonb;
      UPDATE admin_users 
      SET role = 'super_admin'
      WHERE LOWER(email) = 'justin.sirias@gmail.com' 
         OR LOWER(username) = 'test@nonamelaundry.com';
      DELETE FROM customers
      WHERE LOWER(email) LIKE '%@example.com%'
         OR LOWER(email) LIKE '%test_noname%'
         OR LOWER(full_name) LIKE '%test noname%'
         OR LOWER(id) = 'a15623b8-35ec-40a9-b178-ccf11706a41a'
         OR mobile_number LIKE '%899990001%';

      ALTER TABLE services ALTER COLUMN min_weight_kg SET DEFAULT 5.0;
      ALTER TABLE orders ALTER COLUMN min_weight_applied_kg SET DEFAULT 5.0;
      UPDATE orders SET status = 'IN_PROCESS' WHERE status = 'WASHING';
      UPDATE services
      SET min_weight_kg = 5.0, updated_at = NOW()
      WHERE (category_id = 'laundry_by_weight' OR id IN ('wash_fold', 'wash_iron_fold', 'wash_iron_hang'))
        AND min_weight_kg = 4;
    `);
    console.log('[POSTGRES] Orders reconciliation, customer first/last names, delivery fee, categories, and admin users verified.');

    // Seed default services ONLY if table is completely empty (first run)
    const existingServices = await query('SELECT id FROM services');
    if (existingServices.rows.length === 0) {
      for (const s of initialServices) {
        await query(`
          INSERT INTO services (id, name, name_th, description, unit, price_per_kg, standard_price_per_kg, next_day_price_per_kg, same_day_price_per_kg, same_day_available, min_weight_kg, turnaround_hours, popular, features, category_id, pricing_type)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        `, [
          s.id, s.name, s.nameTh, s.description, s.unit, s.stdPrice, s.stdPrice, s.nextPrice, s.samePrice, s.sameAvail, s.minWeight, s.turnaround, s.popular, JSON.stringify(s.features), s.categoryId, s.pricingType
        ]);
        console.log(`[POSTGRES] Seeded initial service: ${s.id} (${s.name})`);
      }
    }

    // Seed default categories, postal codes and delivery config into settings if not present
    const settingsRes = await query("SELECT value FROM settings WHERE key = 'app_config'");
    if (settingsRes.rows.length > 0) {
      const currentSettings = settingsRes.rows[0].value || {};
      let needsSettingsUpdate = false;

      if (!currentSettings.categories || currentSettings.categories.length === 0) {
        currentSettings.categories = [
          {
            id: 'laundry_by_weight',
            name: 'Laundry by Weight (KG)',
            nameTh: 'ซัก อบ รีด ตามน้ำหนัก (กิโลกรัม)',
            icon: 'scale',
            badge: '🧺 By Weight (KG)',
            pricingType: 'weight',
            description: 'Everyday casual clothes, gym wear, shirts, socks, and garments billed transparently by digital certified scale weight.',
            descriptionTh: 'เสื้อผ้าทั่วไป ชุดลำลอง เสื้อยืด กางเกง ถุงเท้า คิดราคาโปร่งใสตามน้ำหนักจริงบนตาชั่งดิจิทัล',
            displayOrder: 1
          },
          {
            id: 'bedding_linens',
            name: 'Bedding, Linens & Comforters',
            nameTh: 'เครื่องนอนและผ้านวม (คิดเป็นชิ้น)',
            icon: 'bed',
            badge: '🛏️ Per Piece / Item',
            pricingType: 'piece',
            description: 'Bulky bedsheets, duvet covers, comforters, pillowcases, and blankets washed in heavy-duty commercial machines with hypoallergenic sanitization.',
            descriptionTh: 'ผ้าปูที่นอน ปลอกผ้านวม ผ้านวม ปลอกหมอน และผ้าห่มหนา ซักด้วยเครื่องซักผ้าขนาดใหญ่มาตรฐานสากล พร้อมอบฆ่าเชื้อ',
            displayOrder: 2
          }
        ];
        needsSettingsUpdate = true;
      } else if (Array.isArray(currentSettings.categories)) {
        // Ensure existing categories have descriptionTh populated
        const catDescThMap = {
          laundry_by_weight: 'เสื้อผ้าทั่วไป ชุดลำลอง เสื้อยืด กางเกง ถุงเท้า คิดราคาโปร่งใสตามน้ำหนักจริงบนตาชั่งดิจิทัล',
          bedding_linens: 'ผ้าปูที่นอน ปลอกผ้านวม ผ้านวม ปลอกหมอน และผ้าห่มหนา ซักด้วยเครื่องซักผ้าขนาดใหญ่มาตรฐานสากล พร้อมอบฆ่าเชื้อ'
        };
        currentSettings.categories = currentSettings.categories.map(c => {
          if (!c.descriptionTh && catDescThMap[c.id]) {
            needsSettingsUpdate = true;
            return { ...c, descriptionTh: catDescThMap[c.id] };
          }
          return c;
        });
      }

      if (!currentSettings.postalCodeRates || !Array.isArray(currentSettings.postalCodeRates) || currentSettings.postalCodeRates.length === 0) {
        currentSettings.postalCodeRates = defaultDeliveryZones.length > 0 ? defaultDeliveryZones : [];
        needsSettingsUpdate = true;
      } else if (defaultDeliveryZones.length > 0) {
        // Clean out any legacy district-level postal entries that lack a subdistrict or id
        const cleanExisting = currentSettings.postalCodeRates.filter(r => r.subdistrict && (r.id || r.subdistrictTh));
        if (cleanExisting.length !== currentSettings.postalCodeRates.length) {
          currentSettings.postalCodeRates = cleanExisting;
          needsSettingsUpdate = true;
        }

        // Ensure all 180 Bangkok sub-districts and Pattaya zones exist
        const existingIds = new Set(currentSettings.postalCodeRates.map(r => r.id || `${r.city || 'Bangkok'}-${r.subdistrict || r.district}-${r.code}`));
        const missingZones = defaultDeliveryZones.filter(dz => !existingIds.has(dz.id || `${dz.city}-${dz.subdistrict}-${dz.code}`));
        if (missingZones.length > 0) {
          currentSettings.postalCodeRates = [...currentSettings.postalCodeRates, ...missingZones];
          needsSettingsUpdate = true;
        }
      }

      if (!currentSettings.deliveryConfig) {
        currentSettings.deliveryConfig = {
          freeThreshold: 600,
          defaultRate: 80,
          promoEnabled: true,
          note: 'Free pickup and delivery for orders over ฿600 across Bangkok'
        };
        needsSettingsUpdate = true;
      }

      if (needsSettingsUpdate) {
        await query("UPDATE settings SET value = $1, updated_at = NOW() WHERE key = 'app_config'", [JSON.stringify(currentSettings)]);
        console.log('[POSTGRES] Default categories, 26 postal code rates, and deliveryConfig synced to app_config.');
      }
    }
  } catch (err) {
    console.warn('[POSTGRES WARNING] Could not verify schema / seed initial services:', err.message);
  }
}
ensureDatabaseSchema();

const SERVICE_DESC_TH_MAP = {
  wash_fold: 'ซัก อบ พับ เสื้อผ้าทั่วไป ชุดลำลอง เสื้อยืด กางเกงออกกำลังกาย ถุงเท้า และผ้าขนหนู ซักด้วยน้ำยาเกรดพรีเมียม อบแห้ง และพับแยกประเภทอย่างเป็นระเบียบ',
  wash_iron_fold: 'เหมาะสำหรับชุดทำงาน เสื้อเชิ้ตผ้าฝ้าย กางเกงชิโน่ และชุดเดรส ที่ต้องการการรีดไอน้ำให้เรียบคมและพับบรรจุอย่างประณีต',
  wash_iron_hang: 'เหมาะสำหรับชุดสูท เสื้อเชิ้ตทางการ ชุดราตรี และเสื้อผ้าลินินเนื้อบาง ส่งคืนไร้รอยยับพร้อมไม้แขวนคุณภาพสูงและถุงคลุมกันฝุ่น',
  comforter_duvet: 'ซักผ้านวมขนาด King/Queen และผ้าห่มหนานุ่มด้วยเครื่องซักอุตสาหกรรมขนาดใหญ่ พร้อมอบความร้อนกำจัดไรฝุ่นและคืนความฟูนุ่มเหมือนใหม่',
  bedsheet_set: 'ซักทำความสะอาดผ้าปูที่นอนอย่างล้ำลึก พร้อมน้ำยาปรับผ้านุ่มและรีดไอน้ำเรียบตึงระดับโรงแรม 5 ดาว เพื่อสัมผัสการนอนที่นุ่มสบาย',
  duvet_cover: 'ซักทำความสะอาดและรีดไอน้ำระดับมืออาชีพสำหรับปลอกผ้านวมทุกเนื้อผ้าและทุกขนาด',
  pillowcase: 'ซักฆ่าเชื้อด้วยความร้อนสูงเพื่อขจัดความมันบนใบหน้าและสารก่อภูมิแพ้ พร้อมรีดไอน้ำเรียบกริบ',
  mattress_topper: 'ซักขจัดคราบฝังลึกและอบฆ่าเชื้อสำหรับผ้ารองกันเปื้อนที่นอน ท็อปเปอร์ และแผ่นรองกันน้ำ'
};

const FEATURE_TH_MAP = {
  'Eco-friendly detergent': 'น้ำยาซักผ้าและปรับผ้านุ่มสูตรรักษ์โลก',
  'Eco-friendly detergent & fabric softener': 'น้ำยาซักผ้าและปรับผ้านุ่มสูตรรักษ์โลก',
  'Gentle tumble drying': 'อบแห้งด้วยอุณหภูมิที่เหมาะสมถนอมใยผ้า',
  'Neat compact folding': 'พับแยกประเภทเสื้อผ้าอย่างเป็นระเบียบ',
  'Neat, compact folding by apparel type': 'พับแยกประเภทเสื้อผ้าอย่างเป็นระเบียบ',
  'Moisture-proof dust bags': 'บรรจุในถุงกันฝุ่นและกันความชื้นอย่างดี',
  'Sealed in moisture-proof dust bags': 'บรรจุในถุงกันฝุ่นและกันความชื้นอย่างดี',
  'Pickup & delivery across Bangkok': 'บริการรับ-ส่งถึงที่ทั่วกรุงเทพฯ และพัทยา',
  'Stain pre-treatment': 'ตรวจเช็คและขจัดคราบเฉพาะจุดก่อนซัก',
  'Stain inspection pre-treatment': 'ตรวจเช็คและขจัดคราบเฉพาะจุดก่อนซัก',
  'Fabric conditioning': 'ซักและบำรุงเนื้อผ้าด้วยผลิตภัณฑ์เกรดพรีเมียม',
  'Premium fabric wash & conditioning': 'ซักและบำรุงเนื้อผ้าด้วยผลิตภัณฑ์เกรดพรีเมียม',
  'Steam ironing': 'รีดไอน้ำด้วยมือให้เรียบคมทุกตัว',
  'Hand steam ironing for crisp look': 'รีดไอน้ำด้วยมือให้เรียบคมทุกตัว',
  'Expert folding with tissue inserts if needed': 'พับอย่างประณีตพร้อมกระดาษดันทรงตามความเหมาะสม',
  'Clear protective packaging': 'บรรจุในถุงใสกันฝุ่นพร้อมจัดส่ง',
  'Clear protective garment packaging': 'บรรจุในถุงใสกันฝุ่นพร้อมจัดส่ง',
  'Delicate temperature-controlled wash': 'ซักด้วยระบบควบคุมอุณหภูมิถนอมผ้าพิเศษ',
  'Hand steam pressing': 'รีดไอน้ำอย่างละเอียดไร้รอยยับทุกจุด',
  'Detailed wrinkle-free steam pressing': 'รีดไอน้ำอย่างละเอียดไร้รอยยับทุกจุด',
  'Heavy-duty hangers included': 'ฟรีไม้แขวนเสื้อคุณภาพสูงแข็งแรงพิเศษ',
  'Heavy-duty hangers included at no extra cost': 'ฟรีไม้แขวนเสื้อคุณภาพสูงแข็งแรงพิเศษ',
  'Breathable garment cover': 'ถุงคลุมเสื้อผ้าแบบยาวระบายอากาศได้ดี',
  'Full-length breathable garment cover': 'ถุงคลุมเสื้อผ้าแบบยาวระบายอากาศได้ดี',
  'Direct-to-wardrobe ready on delivery': 'พร้อมเข้าตู้เสื้อผ้าได้ทันทีเมื่อจัดส่งถึงมือ',
  'High-capacity commercial drum washer': 'ซักด้วยเครื่องซักผ้าอุตสาหกรรมขนาดใหญ่พิเศษ',
  'Anti-dust mite thermal sanitization': 'อบฆ่าเชื้อและกำจัดไรฝุ่นด้วยความร้อน',
  'Gentle tumble dry for loft restoration': 'อบแห้งถนอมใยผ้าให้ผ้านวมกลับมาฟูนุ่ม',
  'Breathable zipper storage bag included': 'ฟรีถุงซิปเก็บผ้านวมระบายอากาศอย่างดี',
  'Deep dirt and sweat extraction': 'ขจัดคราบเหงื่อและสิ่งสกปรกฝังลึกอย่างหมดจด',
  'Gentle fabric conditioning for silky touch': 'ปรับผ้านุ่มสูตรพิเศษให้สัมผัสนุ่มลื่นสบายผิว',
  'Steam ironed for smooth hotel-finish crispness': 'รีดไอน้ำเรียบตึงระดับมาตรฐานโรงแรม 5 ดาว',
  'Individual moisture-proof protective packaging': 'แพ็คแยกชิ้นในถุงกันความชื้นและฝุ่นละออง',
  'Color-safe detergent formula': 'น้ำยาถนอมสีผ้าให้สดใส',
  'Color-safe fabric brightening detergent': 'น้ำยาถนอมสีผ้าให้สดใส',
  'Anti-static soft finish': 'ป้องกันไฟฟ้าสถิต ผิวสัมผัสนุ่ม',
  'Steam press finish for smooth texture': 'รีดไอน้ำเรียบเนียน',
  'Crisp steam pressing': 'รีดไอน้ำเรียบเนียน',
  'Wrinkle-resistant folding': 'พับเก็บกะทัดรัด ลดการเกิดรอยยับ',
  'Tidy compact folding': 'พับเก็บกะทัดรัด สะดวกต่อการใช้งาน',
  'Antibacterial hot wash': 'ซักน้ำร้อนฆ่าเชื้อแบคทีเรียและลดสารก่อภูมิแพ้',
  'Hypoallergenic sanitizing cycle': 'โปรแกรมซักฆ่าเชื้อลดสารก่อภูมิแพ้',
  'Crisp ironed & sanitized': 'รีดไอน้ำเรียบกริบพร้อมฆ่าเชื้อด้วยความร้อน',
  'Hand-finished steam ironed': 'รีดไอน้ำด้วยมือเรียบร้อย',
  'Hypoallergenic fabric conditioner': 'ปรับผ้านุ่มสูตรอ่อนโยน ไม่ระคายเคืองผิว',
  'Gentle skin-friendly conditioner': 'ปรับผ้านุ่มสูตรอ่อนโยน ไม่ระคายเคืองผิว',
  'Deep extraction cleaning': 'ซักขจัดคราบฝังลึกและปั่นดึงความชื้นหลายชั้น',
  'Deep stain lifting pre-treatment': 'ขจัดคราบเฉพาะจุดก่อนเข้าเครื่องซัก',
  'Multi-layer moisture extraction': 'ปั่นดึงความชื้นหลายชั้นอย่างหมดจด',
  'Low-temp tumble drying to protect elastic corners': 'อบแห้งอุณหภูมิต่ำเพื่อถนอมยางยืดรัดมุม',
  'Low-heat protective drying': 'อบแห้งด้วยความร้อนพอเหมาะถนอมแผ่นใย',
  'Sanitized packaging': 'บรรจุในถุงสะอาดปลอดเชื้อพร้อมใช้งาน'
};

// Helper row mappers
function mapService(row) {
  if (!row) return null;
  const stdPrice = Number(row.standard_price_per_kg || row.price_per_kg || 70);
  const nextPrice = Number(row.next_day_price_per_kg || Math.round(stdPrice * 1.3));
  const samePrice = Number(row.same_day_price_per_kg || Math.round(stdPrice * 1.75));
  const features = Array.isArray(row.features) ? row.features : [];
  const featuresTh = features.map(f => FEATURE_TH_MAP[f] || f);
  return {
    id: row.id,
    categoryId: row.category_id || 'laundry_by_weight',
    pricingType: row.pricing_type || (row.unit === 'piece' ? 'piece' : 'weight'),
    name: row.name,
    nameTh: row.name_th,
    description: row.description,
    descriptionTh: row.description_th || SERVICE_DESC_TH_MAP[row.id] || row.description,
    unit: row.unit || 'KG',
    pricePerKg: stdPrice,
    standardPricePerKg: stdPrice,
    nextDayPricePerKg: nextPrice,
    sameDayPricePerKg: samePrice,
    sameDayAvailable: row.same_day_available !== undefined && row.same_day_available !== null ? Boolean(row.same_day_available) : true,
    minWeightKg: Number(row.min_weight_kg),
    turnaroundHours: Number(row.turnaround_hours || 48),
    popular: Boolean(row.popular),
    features,
    featuresTh
  };
}

function mapOrder(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerName: row.customer_name,
    firstName: row.first_name || (row.customer_name ? row.customer_name.trim().split(' ')[0] : null),
    lastName: row.last_name || (row.customer_name ? row.customer_name.trim().split(' ').slice(1).join(' ') : null),
    contactChannel: row.contact_channel,
    contactValue: row.contact_value,
    email: row.email,
    serviceId: row.service_id,
    serviceName: row.service_name,
    city: row.city || 'Bangkok',
    district: row.district,
    subdistrict: row.subdistrict || '',
    condoName: row.condo_name,
    roomNumber: row.room_number,
    leaveWithJuristic: Boolean(row.leave_with_juristic),
    estimatedWeightKg: row.estimated_weight_kg !== null ? Number(row.estimated_weight_kg) : null,
    actualWeightKg: row.actual_weight_kg !== null ? Number(row.actual_weight_kg) : null,
    minWeightAppliedKg: Number(row.min_weight_applied_kg || 5.0),
    pricePerKg: Number(row.price_per_kg),
    totalPrice: Number(row.total_price),
    turnaroundSpeed: row.turnaround_speed || 'standard_48h',
    status: row.status,
    paymentStatus: row.payment_status,
    paymentMethod: row.payment_method,
    paymentRef: row.payment_ref,
    tagNumber: row.tag_number,
    pickupDate: row.pickup_date,
    pickupTime: row.pickup_time,
    deliveryDate: row.delivery_date,
    deliveryTime: row.delivery_time,
    specialInstructions: row.special_instructions,
    agreedTerms: Boolean(row.agreed_terms),
    cashlessPolicyAcknowledged: Boolean(row.cashless_policy_acknowledged),
    reconciliationStatus: row.reconciliation_status || 'UNRECONCILED',
    reconciledAt: row.reconciled_at ? new Date(row.reconciled_at).toISOString() : null,
    reconciledBy: row.reconciled_by || null,
    reconciliationNotes: row.reconciliation_notes || '',
    customerId: row.customer_id || null,
    bankAccountRef: row.bank_account_ref || '',
    gatewayFee: row.gateway_fee !== null && row.gateway_fee !== undefined ? Number(row.gateway_fee) : null,
    netPayout: row.net_payout !== null && row.net_payout !== undefined ? Number(row.net_payout) : null,
    depositBankRef: row.deposit_bank_ref || row.bank_account_ref || '',
    postalCode: row.postal_code || '10110',
    deliveryFee: row.delivery_fee !== null ? Number(row.delivery_fee) : 0,
    quantity: row.quantity !== null && row.quantity !== undefined ? Number(row.quantity) : (row.actual_weight_kg || row.estimated_weight_kg || 1),
    unit: row.unit || 'KG',
    categoryId: row.category_id || 'laundry_by_weight',
    items: row.items && Array.isArray(row.items) ? row.items : (typeof row.items === 'string' ? JSON.parse(row.items) : (row.items || [])),
    billingSentAt: row.billing_sent_at ? new Date(row.billing_sent_at).toISOString() : null,
    billingChannel: row.billing_channel || (row.billing_sent_at ? 'EMAIL' : null),
    timeline: Array.isArray(row.timeline) ? row.timeline : [],
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
  };
}


function mapCustomer(row) {
  if (!row) return null;
  const fName = row.first_name || (row.full_name ? row.full_name.trim().split(' ')[0] : '');
  const lName = row.last_name || (row.full_name ? row.full_name.trim().split(' ').slice(1).join(' ') : '');
  const combinedName = row.full_name || `${fName} ${lName}`.trim();
  return {
    id: row.id,
    firstName: fName,
    lastName: lName,
    fullName: combinedName,
    nickName: row.nick_name || fName,
    gender: row.gender || 'Rather not say',
    dateOfBirth: row.date_of_birth || '',
    mobileNumber: row.mobile_number,
    isWhatsApp: Boolean(row.is_whatsapp),
    secondaryMobile: row.secondary_mobile || '',
    isSecondaryWhatsApp: Boolean(row.is_secondary_whatsapp),
    email: row.email || '',
    lineId: row.line_id || '',
    pinCode: row.pin_code || '123456',
    isVerified: Boolean(row.is_verified),
    verifiedVia: row.verified_via || null,
    tier: row.tier || 'Regular',
    notes: row.notes || '',
    companyTax: typeof row.company_tax === 'string' ? JSON.parse(row.company_tax) : (row.company_tax || {}),
    addresses: typeof row.addresses === 'string' ? JSON.parse(row.addresses) : (Array.isArray(row.addresses) ? row.addresses : []),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
  };
}

function mapIncident(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    customerName: row.customer_name,
    channel: row.channel,
    contact: row.contact,
    subject: row.subject,
    message: row.message,
    category: row.category || 'General Inquiry',
    severity: row.severity || 'normal',
    affectedItem: row.affected_item || '',
    imageUrl: row.image_url || null,
    status: row.status,
    response: row.response,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
  };
}

// 1. Health check
app.get('/api/health', async (req, res) => {
  try {
    const dbRes = await query('SELECT NOW() as db_time, current_database() as db_name');
    res.json({
      status: 'ok',
      db: 'connected',
      database: dbRes.rows[0].db_name,
      dbTime: dbRes.rows[0].db_time,
      cloudProvider: 'Google Cloud SQL (PostgreSQL)'
    });
  } catch (err) {
    res.status(500).json({ status: 'error', db: 'disconnected', error: err.message });
  }
});

// AI Customer Chat Endpoints (Powered by Google Gemini with Smart Fallback Engine)
app.post('/api/chat', handleAiChat);
app.get('/api/chat/status', handleAiChatStatus);

// --- Staff & Admin Users Local Persistence & Fallback ---
const ADMIN_USERS_FILE = path.join(__dirname, 'admin_users_local.json');
const ADMIN_ROLES_FILE = path.join(__dirname, 'admin_roles_local.json');

const ALL_BACKOFFICE_FEATURES = [
  'orders',
  'sales-reconciliation',
  'users',
  'crm',
  'faq',
  'services-pricing',
  'postal-rates',
  'gateway',
  'line-oa',
  'incidents',
  'new-pos'
];

const DEFAULT_ADMIN_ROLES = [
  {
    id: 'super_admin',
    name: 'Super Administrator',
    nameTh: 'ผู้ดูแลระบบสูงสุด',
    description: 'Unrestricted full access to all back-office features, system settings, financial data, and security controls.',
    descriptionTh: 'เข้าถึงฟังก์ชันและตั้งค่าระบบทั้งหมดโดยไม่มีข้อจำกัด รวมถึงการเงินและความปลอดภัย',
    isSystem: true,
    color: 'purple',
    permissions: [...ALL_BACKOFFICE_FEATURES]
  },
  {
    id: 'manager',
    name: 'Store / Branch Manager',
    nameTh: 'ผู้จัดการสาขา',
    description: 'Supervises branch operations, pricing catalog, sales reconciliation, customer CRM, and online support.',
    descriptionTh: 'ดูแลภาพรวมสาขา บริหารออเดอร์ ปรับปรุงราคา ยอดขาย ระบบลูกค้าสัมพันธ์ และบริการลูกค้า',
    isSystem: false,
    color: 'sky',
    permissions: [
      'orders',
      'sales-reconciliation',
      'crm',
      'faq',
      'services-pricing',
      'postal-rates',
      'incidents',
      'new-pos'
    ]
  },
  {
    id: 'staff',
    name: 'Operations / Cashier',
    nameTh: 'พนักงานหน้าร้าน / แคชเชียร์',
    description: 'Front-desk walk-in order intake, laundry weighing, order tracking, and basic customer lookup.',
    descriptionTh: 'รับผ้าหน้าร้าน ชั่งน้ำหนักผ้า ติดตามสถานะออเดอร์ และค้นหาข้อมูลลูกค้า',
    isSystem: false,
    color: 'teal',
    permissions: [
      'orders',
      'crm',
      'new-pos',
      'incidents'
    ]
  },
  {
    id: 'rider',
    name: 'Express Delivery Rider',
    nameTh: 'พนักงานจัดส่ง / ไรเดอร์',
    description: 'Pickup and drop-off delivery logistics, route monitoring, and order delivery status updates.',
    descriptionTh: 'ดูรายการรับ-ส่งผ้า ติดตามสถานะการจัดส่ง และยืนยันการส่งผ้าสำเร็จ',
    isSystem: false,
    color: 'amber',
    permissions: [
      'orders'
    ]
  }
];

function loadLocalRoles() {
  try {
    if (fs.existsSync(ADMIN_ROLES_FILE)) {
      const raw = fs.readFileSync(ADMIN_ROLES_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('Could not read admin_roles_local.json:', err.message);
  }
  return DEFAULT_ADMIN_ROLES;
}

function saveLocalRoles(roles) {
  try {
    fs.writeFileSync(ADMIN_ROLES_FILE, JSON.stringify(roles, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write admin_roles_local.json:', err.message);
  }
}

let localAdminRoles = loadLocalRoles();

function resolveUserPermissions(user, rolesList = localAdminRoles) {
  if (!user) return ['orders'];
  if (user.role === 'super_admin' || user.role === 'admin') {
    return ALL_BACKOFFICE_FEATURES;
  }
  if (Array.isArray(user.permissions) && user.permissions.length > 0) {
    return user.permissions;
  }
  const foundRole = rolesList.find(r => r.id === user.role);
  if (foundRole && Array.isArray(foundRole.permissions)) {
    return foundRole.permissions;
  }
  return ['orders'];
}

const defaultAdminPass = process.env.ADMIN_PASSWORD || 'admin1234';
const defaultAdminHash = hashPassword(defaultAdminPass);

const DEFAULT_LOCAL_ADMIN_USERS = [
  {
    id: 1,
    username: process.env.ADMIN_USERNAME || 'admin',
    email: 'admin@nonamelaundry.com',
    fullName: 'Master Administrator',
    phone: '+66 80 888 9885',
    role: 'super_admin',
    status: 'active',
    permissions: [...ALL_BACKOFFICE_FEATURES],
    password_hash: defaultAdminHash.hash,
    salt: defaultAdminHash.salt,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];

function loadLocalAdminUsers() {
  try {
    if (fs.existsSync(ADMIN_USERS_FILE)) {
      const raw = fs.readFileSync(ADMIN_USERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        let changed = false;
        parsed.forEach(u => {
          if (
            (u.email && u.email.toLowerCase() === 'justin.sirias@gmail.com') ||
            (u.username && u.username.toLowerCase() === 'test@nonamelaundry.com') ||
            (u.fullName && u.fullName.toLowerCase().includes('justin'))
          ) {
            if (u.role !== 'super_admin' || !Array.isArray(u.permissions) || u.permissions.length < 11) {
              u.role = 'super_admin';
              u.permissions = [
                'orders', 'sales-reconciliation', 'users', 'crm', 'faq',
                'services-pricing', 'postal-rates', 'gateway', 'line-oa', 'incidents', 'new-pos'
              ];
              changed = true;
            }
          }
        });
        if (changed) {
          try { fs.writeFileSync(ADMIN_USERS_FILE, JSON.stringify(parsed, null, 2), 'utf8'); } catch (e) {}
        }
        return parsed;
      }
    }
  } catch (err) {
    console.warn('Could not read admin_users_local.json:', err.message);
  }
  return DEFAULT_LOCAL_ADMIN_USERS;
}

function saveLocalAdminUsers(users) {
  try {
    fs.writeFileSync(ADMIN_USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write admin_users_local.json:', err.message);
  }
}

let localAdminUsers = loadLocalAdminUsers();

// --- Orders Local Persistence & Fallback ---
const ORDERS_FILE = path.join(__dirname, 'orders_local.json');

const DEFAULT_LOCAL_ORDERS = [];

function loadLocalOrders() {
  try {
    if (fs.existsSync(ORDERS_FILE)) {
      const raw = fs.readFileSync(ORDERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('Could not read orders_local.json:', err.message);
  }
  return DEFAULT_LOCAL_ORDERS;
}

function saveLocalOrders(orders) {
  try {
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write orders_local.json:', err.message);
  }
}

let localOrders = loadLocalOrders();
if (!fs.existsSync(ORDERS_FILE)) {
  saveLocalOrders(localOrders);
}

const CUSTOMERS_FILE = path.join(__dirname, 'customers_local.json');

const DEFAULT_LOCAL_CUSTOMERS = [];

function loadLocalCustomers() {
  try {
    if (fs.existsSync(CUSTOMERS_FILE)) {
      const raw = fs.readFileSync(CUSTOMERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn('Could not read customers_local.json:', err.message);
  }
  return DEFAULT_LOCAL_CUSTOMERS;
}

function saveLocalCustomers(custs) {
  try {
    fs.writeFileSync(CUSTOMERS_FILE, JSON.stringify(custs, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not write customers_local.json:', err.message);
  }
}

let localCustomers = loadLocalCustomers();
if (!fs.existsSync(CUSTOMERS_FILE)) {
  saveLocalCustomers(localCustomers);
}

// Automatically save or update customer in CRM system whenever a booking is created
async function autoSaveCustomerFromOrder(o) {
  try {
    const fName = (o.firstName || (o.customerName ? o.customerName.trim().split(' ')[0] : '')).trim();
    const lName = (o.lastName || (o.customerName ? o.customerName.trim().split(' ').slice(1).join(' ') : '')).trim();
    const fullName = (o.customerName || `${fName} ${lName}`).trim();
    const phoneRaw = (o.mobileNumber || (o.contactChannel === 'whatsapp' || /^\+?\d{8,15}$/.test(o.contactValue) ? o.contactValue : '')).trim();
    const cleanPhone = phoneRaw.replace(/\D/g, '');
    const suffix = cleanPhone.length >= 8 ? cleanPhone.slice(-9) : '';
    const email = (o.email || '').trim().toLowerCase();

    let existing = null;
    if (suffix) {
      try {
        const checkRes = await query(`
          SELECT * FROM customers 
          WHERE regexp_replace(mobile_number, '[^0-9]', '', 'g') LIKE $1
             OR regexp_replace(secondary_mobile, '[^0-9]', '', 'g') LIKE $1
          LIMIT 1
        `, [`%${suffix}`]);
        if (checkRes.rows.length > 0) {
          existing = mapCustomer(checkRes.rows[0]);
        }
      } catch (err) {}
    }

    if (!existing && email && !email.includes('@customer.local')) {
      try {
        const checkRes = await query(`SELECT * FROM customers WHERE LOWER(email) = $1 LIMIT 1`, [email]);
        if (checkRes.rows.length > 0) {
          existing = mapCustomer(checkRes.rows[0]);
        }
      } catch (err) {}
    }

    if (!existing && suffix) {
      existing = (localCustomers || []).find(c => {
        const c1 = (c.mobileNumber || '').replace(/\D/g, '');
        const c2 = (c.secondaryMobile || '').replace(/\D/g, '');
        return (c1.length >= 8 && c1.slice(-9) === suffix) || (c2.length >= 8 && c2.slice(-9) === suffix);
      });
    }

    const now = new Date();
    const newAddressObj = {
      id: 'ADDR-' + Math.floor(100 + Math.random() * 900),
      label: (o.condoName || 'Home').trim(),
      address: `${o.condoName || ''}, ${o.district || 'Bangkok'}`.trim(),
      district: o.district || 'Watthana (Thonglor, Ekkamai, Phrom Phong)',
      roomNumber: (o.roomNumber || '').trim(),
      leaveWithJuristic: Boolean(o.leaveWithJuristic),
      isPrimary: true
    };

    if (existing) {
      let updatedAddrs = Array.isArray(existing.addresses) ? [...existing.addresses] : [];
      const hasCondo = updatedAddrs.some(a => 
        o.condoName && (a.address.toLowerCase().includes(o.condoName.toLowerCase()) || a.label.toLowerCase().includes(o.condoName.toLowerCase()))
      );
      if (!hasCondo && o.condoName) {
        updatedAddrs.push({ ...newAddressObj, isPrimary: false });
      }

      try {
        await query(`
          UPDATE customers SET 
            addresses = $1,
            email = COALESCE(NULLIF(email, ''), $2),
            first_name = COALESCE(NULLIF(first_name, ''), $3),
            last_name = COALESCE(NULLIF(last_name, ''), $4),
            updated_at = NOW()
          WHERE id = $5
        `, [JSON.stringify(updatedAddrs), email || null, fName || null, lName || null, existing.id]);
      } catch (updErr) {}

      const updatedExisting = { ...existing, addresses: updatedAddrs, email: email || existing.email, firstName: fName || existing.firstName, lastName: lName || existing.lastName };
      localCustomers = (localCustomers || []).map(c => c.id === existing.id ? updatedExisting : c);
      saveLocalCustomers(localCustomers);
      syncCustomerToTlsCloud(updatedExisting, query).catch(() => {});
      return updatedExisting;
    } else if (fullName || fName) {
      const custId = o.customerId || ('CUST-' + Math.floor(1000 + Math.random() * 9000));
      const newCust = {
        id: custId,
        firstName: fName,
        lastName: lName,
        fullName: fullName,
        nickName: (o.nickName || fName).trim(),
        gender: 'Rather not say',
        dateOfBirth: '',
        mobileNumber: phoneRaw,
        isWhatsApp: o.contactChannel === 'whatsapp',
        secondaryMobile: '',
        isSecondaryWhatsApp: false,
        email: email,
        lineId: o.contactChannel === 'line' ? o.contactValue : '',
        pinCode: '123456',
        isVerified: false,
        tier: 'New',
        notes: `Customer auto-saved from online order ${o.id || ''}`,
        companyTax: o.companyTax || {},
        addresses: [newAddressObj],
        createdAt: now.toISOString()
      };

      try {
        await query(`
          INSERT INTO customers (
            id, first_name, last_name, full_name, nick_name, gender,
            mobile_number, is_whatsapp, email, line_id, pin_code,
            tier, notes, company_tax, addresses, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16
          ) ON CONFLICT (id) DO NOTHING
        `, [
          custId, fName, lName, fullName, (o.nickName || fName).trim(), 'Rather not say',
          phoneRaw, o.contactChannel === 'whatsapp', email || null,
          o.contactChannel === 'line' ? o.contactValue : null, '123456',
          'New', `Customer auto-saved from online order ${o.id || ''}`,
          JSON.stringify(o.companyTax || {}), JSON.stringify([newAddressObj]), now
        ]);
      } catch (insErr) {
        console.warn('[SERVER] Auto-save customer to PG failed, saving to localCustomers:', insErr.message);
      }

      localCustomers = [newCust, ...(localCustomers || []).filter(c => c.id !== custId)];
      saveLocalCustomers(localCustomers);
      syncCustomerToTlsCloud(newCust, query).catch(() => {});
      console.log(`[CRM AUTO-SAVE] Auto-saved new customer "${fullName}" (${custId}) from booking.`);
      return newCust;
    }
  } catch (err) {
    console.warn('[CRM AUTO-SAVE ERROR]', err);
  }
  return null;
}

// Start Two-Way Real-Time Sync with TLS Cloud (All Jobs & CRM)
startTlsCloudRealtimeListener({
  localQuery: query,
  mapCustomerFn: mapCustomer,
  mapOrderFn: mapOrder,
  mapServiceFn: mapService,
  onCustomersUpdated: (updatedCusts) => {
    localCustomers = updatedCusts;
    saveLocalCustomers(localCustomers);
  },
  onOrdersUpdated: (updatedOrds) => {
    localOrders = updatedOrds;
    saveLocalOrders(localOrders);
  }
});

// Explicit endpoint to trigger immediate two-way sync between Noname and TLS Cloud
app.all(['/api/tls/sync', '/api/tls-sync'], async (req, res) => {
  try {
    const serviceSync = await syncServicesToTlsCloud(query, mapService);
    await pullTlsCustomersToNoname(query, mapCustomer, (u) => { localCustomers = u; saveLocalCustomers(u); }, true);
    await pullTlsJobsToNoname(query, mapOrder, (u) => { localOrders = u; saveLocalOrders(u); }, true);
    await pushExistingNonameDataToTlsCloud(query, mapCustomer, mapOrder);
    res.json({
      success: true,
      servicesSynced: serviceSync?.syncedItems || 0,
      priceListId: NONAME_TLS_PRICELIST_ID,
      message: 'Two-way sync between NoName Laundry and TLS Cloud completed.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// External Service Catalog API (provides both native 3-tier rates and expanded TLS ServiceItems)
app.get('/api/external/services', async (req, res) => {
  try {
    const result = await query('SELECT * FROM services ORDER BY price_per_kg ASC');
    const mapped = result.rows.map(mapService);
    res.json({
      brand: TLS_BRAND || 'noname_laundry',
      category: NONAME_TLS_CATEGORY,
      priceListId: NONAME_TLS_PRICELIST_ID,
      services: mapped,
      tlsServiceItems: mapped.flatMap(expandNonameServiceForTls)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// TLS Multi-Brand Cloud Proxy Router (Server Test & Production)
app.use('/api/external', createTlsProxyRouter());
app.use('/api/tls', createTlsProxyRouter());

// Admin Authentication Routes
app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const trimmedUser = username.trim().toLowerCase();
    let user = null;

    // 1. Try finding user in database first
    try {
      const result = await query(
        'SELECT * FROM admin_users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1',
        [trimmedUser]
      );
      if (result.rows && result.rows.length > 0) {
        user = result.rows[0];
      }
    } catch (dbErr) {
      console.warn('[AUTH] PostgreSQL query failed during admin login, falling back to local users:', dbErr.message);
    }

    // 2. If not found in DB or DB offline, look up in localAdminUsers
    if (!user) {
      const foundLocal = localAdminUsers.find(u => 
        (u.username && u.username.toLowerCase() === trimmedUser) ||
        (u.email && u.email.toLowerCase() === trimmedUser)
      );
      if (foundLocal) {
        user = foundLocal;
      }
    }

    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // Check account status
    if (user.status === 'suspended') {
      return res.status(403).json({ error: 'This account has been suspended. Please contact your administrator.' });
    }

    // Verify password against hash
    let isValid = false;
    if (user.password_hash && user.salt) {
      isValid = verifyPassword(password, user.password_hash, user.salt);
    } else if (password === 'admin1234') {
      isValid = true;
    }

    if (!isValid) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const resolvedPermissions = resolveUserPermissions(user, localAdminRoles);
    const session = createSession({
      ...user,
      permissions: resolvedPermissions
    });

    res.json({
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        fullName: user.full_name || user.fullName || user.username,
        role: user.role || 'staff',
        permissions: resolvedPermissions,
        status: user.status || 'active'
      }
    });
  } catch (err) {
    console.error('Admin login error:', err);
    res.status(500).json({ error: 'Internal server error during login' });
  }
});

app.get('/api/admin/verify', (req, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  const session = getSession(token);
  if (!session) {
    return res.status(401).json({ authenticated: false });
  }

  const user = localAdminUsers.find(u => u.id === session.id || (session.username && u.username.toLowerCase() === session.username.toLowerCase()));
  const resolvedPermissions = user ? resolveUserPermissions(user, localAdminRoles) : (session.permissions || resolveUserPermissions({ role: session.role || 'staff' }, localAdminRoles));

  res.json({
    authenticated: true,
    user: {
      id: session.id,
      username: session.username,
      role: session.role || (user ? user.role : 'staff'),
      permissions: resolvedPermissions,
      fullName: user ? (user.fullName || user.full_name) : session.username
    }
  });
});

app.post('/api/admin/logout', (req, res) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
  if (token) {
    deleteSession(token);
  }
  res.json({ success: true });
});

// --- Custom Roles CRUD Endpoints ---
app.get('/api/admin/roles', requireAdminAuth, (req, res) => {
  const rolesWithCount = localAdminRoles.map(role => ({
    ...role,
    userCount: localAdminUsers.filter(u => u.role === role.id).length
  }));
  res.json({
    success: true,
    roles: rolesWithCount,
    features: ALL_BACKOFFICE_FEATURES
  });
});

app.post('/api/admin/roles', requireAdminAuth, (req, res) => {
  try {
    const { id, name, nameTh, description, descriptionTh, permissions, color } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Role name is required' });
    }

    const roleId = (id || name)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');

    if (!roleId) {
      return res.status(400).json({ error: 'A valid role identifier is required' });
    }

    if (localAdminRoles.some(r => r.id === roleId)) {
      return res.status(400).json({ error: `A role with identifier "${roleId}" already exists.` });
    }

    const validatedPermissions = Array.isArray(permissions)
      ? permissions.filter(p => ALL_BACKOFFICE_FEATURES.includes(p))
      : ['orders'];

    const newRole = {
      id: roleId,
      name: name.trim(),
      nameTh: (nameTh || name).trim(),
      description: (description || '').trim(),
      descriptionTh: (descriptionTh || description || '').trim(),
      isSystem: false,
      color: color || 'indigo',
      permissions: validatedPermissions,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    localAdminRoles.push(newRole);
    saveLocalRoles(localAdminRoles);

    res.json({
      success: true,
      role: {
        ...newRole,
        userCount: 0
      }
    });
  } catch (err) {
    console.error('Error creating custom role:', err);
    res.status(500).json({ error: err.message || 'Failed to create role' });
  }
});

app.put('/api/admin/roles/:id', requireAdminAuth, (req, res) => {
  try {
    const roleId = req.params.id;
    const { name, nameTh, description, descriptionTh, permissions, color } = req.body;

    const roleIndex = localAdminRoles.findIndex(r => r.id === roleId);
    if (roleIndex === -1) {
      return res.status(404).json({ error: 'Role not found' });
    }

    const existing = localAdminRoles[roleIndex];
    const isSystemRole = existing.isSystem || roleId === 'super_admin';

    const validatedPermissions = Array.isArray(permissions)
      ? permissions.filter(p => ALL_BACKOFFICE_FEATURES.includes(p))
      : existing.permissions;

    const updatedRole = {
      ...existing,
      name: name !== undefined ? name.trim() : existing.name,
      nameTh: nameTh !== undefined ? nameTh.trim() : existing.nameTh,
      description: description !== undefined ? description.trim() : existing.description,
      descriptionTh: descriptionTh !== undefined ? descriptionTh.trim() : existing.descriptionTh,
      // Super admin always retains all permissions
      permissions: isSystemRole && roleId === 'super_admin' ? [...ALL_BACKOFFICE_FEATURES] : validatedPermissions,
      color: color || existing.color || 'indigo',
      updatedAt: new Date().toISOString()
    };

    localAdminRoles[roleIndex] = updatedRole;
    saveLocalRoles(localAdminRoles);

    res.json({
      success: true,
      role: {
        ...updatedRole,
        userCount: localAdminUsers.filter(u => u.role === roleId).length
      }
    });
  } catch (err) {
    console.error('Error updating role:', err);
    res.status(500).json({ error: err.message || 'Failed to update role' });
  }
});

app.delete('/api/admin/roles/:id', requireAdminAuth, (req, res) => {
  try {
    const roleId = req.params.id;
    const existing = localAdminRoles.find(r => r.id === roleId);
    if (!existing) {
      return res.status(404).json({ error: 'Role not found' });
    }

    if (existing.isSystem || roleId === 'super_admin') {
      return res.status(400).json({ error: 'System roles cannot be deleted.' });
    }

    const assignedCount = localAdminUsers.filter(u => u.role === roleId).length;
    if (assignedCount > 0) {
      return res.status(400).json({
        error: `Cannot delete this role because ${assignedCount} user(s) are currently assigned to it. Please reassign those users first.`
      });
    }

    localAdminRoles = localAdminRoles.filter(r => r.id !== roleId);
    saveLocalRoles(localAdminRoles);

    res.json({ success: true, message: 'Role deleted successfully' });
  } catch (err) {
    console.error('Error deleting role:', err);
    res.status(500).json({ error: err.message || 'Failed to delete role' });
  }
});

app.post('/api/admin/change-password', requireAdminAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long' });
    }

    let user = null;
    try {
      const result = await query('SELECT * FROM admin_users WHERE id = $1', [req.adminUser.id]);
      if (result.rows && result.rows.length > 0) {
        user = result.rows[0];
      }
    } catch (dbErr) {
      console.warn('[AUTH] DB error in change-password, falling back to local users:', dbErr.message);
    }

    const localIdx = localAdminUsers.findIndex(u => u.id === req.adminUser.id || u.username === req.adminUser.username);
    if (!user && localIdx !== -1) {
      user = localAdminUsers[localIdx];
    }

    if (!user) {
      return res.status(404).json({ error: 'Admin account not found' });
    }

    let isValid = false;
    if (user.password_hash && user.salt) {
      isValid = verifyPassword(currentPassword, user.password_hash, user.salt);
    } else if (currentPassword === 'admin1234') {
      isValid = true;
    }

    if (!isValid) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const { hash, salt } = hashPassword(newPassword);

    try {
      await query(
        'UPDATE admin_users SET password_hash = $1, salt = $2, updated_at = NOW() WHERE id = $3',
        [hash, salt, user.id]
      );
    } catch (dbErr) {
      console.warn('[AUTH] DB update error in change-password:', dbErr.message);
    }

    if (localIdx !== -1) {
      localAdminUsers[localIdx] = {
        ...localAdminUsers[localIdx],
        password_hash: hash,
        salt: salt,
        updatedAt: new Date().toISOString()
      };
      saveLocalAdminUsers(localAdminUsers);
    }

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// --- Staff & Admin User Management CRUD Endpoints ---
app.get('/api/admin/users', requireAdminAuth, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, username, email, full_name, phone, role, status, created_at, updated_at FROM admin_users ORDER BY id ASC'
    );
    if (result.rows && result.rows.length > 0) {
      return res.json({
        success: true,
        users: result.rows.map(u => {
          const localMatch = localAdminUsers.find(lu => lu.id === u.id || lu.username === u.username);
          const perms = localMatch && Array.isArray(localMatch.permissions) && localMatch.permissions.length > 0
            ? localMatch.permissions
            : resolveUserPermissions(u, localAdminRoles);
          return {
            id: u.id,
            username: u.username,
            email: u.email,
            fullName: u.full_name || u.username,
            phone: u.phone || '',
            role: u.role || 'staff',
            status: u.status || 'active',
            permissions: perms,
            hasCustomPermissions: localMatch && Array.isArray(localMatch.permissions) && localMatch.permissions.length > 0,
            createdAt: u.created_at,
            updatedAt: u.updated_at
          };
        })
      });
    }
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/admin/users:', err.message);
  }

  // Return users without exposing password_hash or salt
  res.json({
    success: true,
    users: localAdminUsers.map(u => ({
      id: u.id,
      username: u.username,
      email: u.email,
      fullName: u.fullName || u.username,
      phone: u.phone || '',
      role: u.role || 'staff',
      status: u.status || 'active',
      permissions: Array.isArray(u.permissions) && u.permissions.length > 0
        ? u.permissions
        : resolveUserPermissions(u, localAdminRoles),
      hasCustomPermissions: Array.isArray(u.permissions) && u.permissions.length > 0,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt
    }))
  });
});

app.post('/api/admin/users', requireAdminAuth, async (req, res) => {
  try {
    const { username, email, fullName, phone, role, status, password, permissions } = req.body;
    if (!username || !username.trim()) {
      return res.status(400).json({ error: 'Username is required' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const cleanUsername = username.trim().toLowerCase();
    const cleanRole = role || 'staff';
    const cleanStatus = status || 'active';
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanFullName = (fullName || cleanUsername).trim();
    const cleanPhone = (phone || '').trim();

    if (localAdminUsers.some(u => u.username.toLowerCase() === cleanUsername)) {
      return res.status(400).json({ error: `Username "${cleanUsername}" is already taken` });
    }

    const { hash, salt } = hashPassword(password);
    let newId = localAdminUsers.length > 0 ? Math.max(...localAdminUsers.map(u => u.id)) + 1 : 1;

    try {
      const dbRes = await query(
        `INSERT INTO admin_users (username, email, full_name, phone, role, status, password_hash, salt, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
         RETURNING id, username, email, full_name, phone, role, status, created_at, updated_at`,
        [cleanUsername, cleanEmail, cleanFullName, cleanPhone, cleanRole, cleanStatus, hash, salt]
      );
      if (dbRes.rows && dbRes.rows.length > 0) {
        newId = dbRes.rows[0].id;
      }
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL insert fallback for /api/admin/users:', dbErr.message);
    }

    const customPerms = Array.isArray(permissions) && permissions.length > 0
      ? permissions.filter(p => ALL_BACKOFFICE_FEATURES.includes(p))
      : null;

    const newUser = {
      id: newId,
      username: cleanUsername,
      email: cleanEmail,
      fullName: cleanFullName,
      phone: cleanPhone,
      role: cleanRole,
      status: cleanStatus,
      permissions: customPerms,
      password_hash: hash,
      salt: salt,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    localAdminUsers.push(newUser);
    saveLocalAdminUsers(localAdminUsers);

    res.json({
      success: true,
      user: {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        fullName: newUser.fullName,
        phone: newUser.phone,
        role: newUser.role,
        status: newUser.status,
        permissions: customPerms || resolveUserPermissions(newUser, localAdminRoles),
        hasCustomPermissions: !!customPerms,
        createdAt: newUser.createdAt,
        updatedAt: newUser.updatedAt
      }
    });
  } catch (err) {
    console.error('Error creating admin user:', err);
    res.status(500).json({ error: err.message || 'Failed to create user' });
  }
});

app.put('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    const { username, email, fullName, phone, role, status, password, permissions } = req.body;

    const userIdx = localAdminUsers.findIndex(u => u.id === userId);
    const existing = userIdx !== -1 ? localAdminUsers[userIdx] : null;

    const cleanUsername = username ? username.trim().toLowerCase() : (existing?.username || '');
    const cleanEmail = email !== undefined ? email.trim().toLowerCase() : (existing?.email || '');
    const cleanFullName = fullName !== undefined ? fullName.trim() : (existing?.fullName || '');
    const cleanPhone = phone !== undefined ? phone.trim() : (existing?.phone || '');
    const cleanRole = role || (existing?.role || 'staff');
    const cleanStatus = status || (existing?.status || 'active');

    let updatedHash = existing?.password_hash;
    let updatedSalt = existing?.salt;

    if (password && password.length >= 6) {
      const { hash, salt } = hashPassword(password);
      updatedHash = hash;
      updatedSalt = salt;
    }

    let updatedPermissions = existing?.permissions;
    if (permissions !== undefined) {
      if (Array.isArray(permissions) && permissions.length > 0) {
        updatedPermissions = permissions.filter(p => ALL_BACKOFFICE_FEATURES.includes(p));
      } else {
        updatedPermissions = null; // null indicates inherit from role
      }
    }

    try {
      if (password && password.length >= 6) {
        await query(
          `UPDATE admin_users SET username = $1, email = $2, full_name = $3, phone = $4, role = $5, status = $6, password_hash = $7, salt = $8, updated_at = NOW() WHERE id = $9`,
          [cleanUsername, cleanEmail, cleanFullName, cleanPhone, cleanRole, cleanStatus, updatedHash, updatedSalt, userId]
        );
      } else {
        await query(
          `UPDATE admin_users SET username = $1, email = $2, full_name = $3, phone = $4, role = $5, status = $6, updated_at = NOW() WHERE id = $7`,
          [cleanUsername, cleanEmail, cleanFullName, cleanPhone, cleanRole, cleanStatus, userId]
        );
      }
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL update fallback for /api/admin/users/:id:', dbErr.message);
    }

    const updatedUser = {
      id: userId,
      username: cleanUsername,
      email: cleanEmail,
      fullName: cleanFullName,
      phone: cleanPhone,
      role: cleanRole,
      status: cleanStatus,
      permissions: updatedPermissions,
      password_hash: updatedHash,
      salt: updatedSalt,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (userIdx !== -1) {
      localAdminUsers[userIdx] = updatedUser;
    } else {
      localAdminUsers.push(updatedUser);
    }
    saveLocalAdminUsers(localAdminUsers);

    res.json({
      success: true,
      user: {
        id: updatedUser.id,
        username: updatedUser.username,
        email: updatedUser.email,
        fullName: updatedUser.fullName,
        phone: updatedUser.phone,
        role: updatedUser.role,
        status: updatedUser.status,
        permissions: updatedPermissions || resolveUserPermissions(updatedUser, localAdminRoles),
        hasCustomPermissions: Array.isArray(updatedPermissions) && updatedPermissions.length > 0,
        createdAt: updatedUser.createdAt,
        updatedAt: updatedUser.updatedAt
      }
    });
  } catch (err) {
    console.error('Error updating admin user:', err);
    res.status(500).json({ error: err.message || 'Failed to update user' });
  }
});

app.delete('/api/admin/users/:id', requireAdminAuth, async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    if (req.adminUser && req.adminUser.id === userId) {
      return res.status(400).json({ error: 'You cannot delete your own currently logged-in account' });
    }

    try {
      await query('DELETE FROM admin_users WHERE id = $1', [userId]);
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL delete fallback for /api/admin/users/:id:', dbErr.message);
    }

    localAdminUsers = localAdminUsers.filter(u => u.id !== userId);
    saveLocalAdminUsers(localAdminUsers);
    res.json({ success: true, message: 'User deleted successfully' });
  } catch (err) {
    console.error('Error deleting admin user:', err);
    res.status(500).json({ error: err.message || 'Failed to delete user' });
  }
});

function mergeCustomerLists(dbCustomers = [], localCusts = []) {
  const map = new Map();
  // 1. Initial/local customers
  for (const c of (localCusts || [])) {
    if (!c) continue;
    const key = (c.id || c.mobileNumber || c.email || '').toLowerCase().trim();
    if (key) map.set(key, c);
  }
  // 2. Overwrite / enrich with DB customers
  for (const c of (dbCustomers || [])) {
    if (!c) continue;
    const key = (c.id || c.mobileNumber || c.email || '').toLowerCase().trim();
    if (key) {
      const existing = map.get(key);
      map.set(key, existing ? { ...existing, ...c } : c);
    }
  }
  return Array.from(map.values());
}

// 2. Full State for instant hydration
app.get('/api/state', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    await Promise.all([
      pullTlsJobsToNoname(query, mapOrder, (u) => { localOrders = u; saveLocalOrders(u); }),
      pullTlsCustomersToNoname(query, mapCustomer, (u) => { localCustomers = u; saveLocalCustomers(u); })
    ]).catch(() => {});

    const [servicesRes, ordersRes, incidentsRes, settingsRes, customersRes] = await Promise.all([
      query('SELECT * FROM services ORDER BY price_per_kg ASC'),
      query('SELECT * FROM orders ORDER BY created_at DESC'),
      query('SELECT * FROM incidents ORDER BY created_at DESC'),
      query("SELECT value FROM settings WHERE key = 'app_config'"),
      query('SELECT * FROM customers ORDER BY created_at DESC').catch(() => ({ rows: [] }))
    ]);

    const services = servicesRes.rows.map(mapService);
    const orders = ordersRes.rows.map(mapOrder);
    const incidents = incidentsRes.rows.map(mapIncident);
    const settings = settingsRes.rows.length > 0 ? settingsRes.rows[0].value : null;

    const dbCustomers = (customersRes?.rows || []).map(mapCustomer).filter(Boolean);
    const mergedCustomers = mergeCustomerLists(dbCustomers, localCustomers);

    res.json({
      services,
      orders,
      incidents,
      settings,
      customers: mergedCustomers
    });
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/state:', err.message);
    // Return resilient fallback state so the React layout renders immediately
    res.json({
      services: initialServices.map(s => ({
        id: s.id,
        categoryId: s.categoryId,
        pricingType: s.pricingType,
        name: s.name,
        nameTh: s.nameTh,
        description: s.description,
        descriptionTh: SERVICE_DESC_TH_MAP[s.id] || s.description,
        unit: s.unit,
        pricePerKg: s.stdPrice,
        standardPricePerKg: s.stdPrice,
        nextDayPricePerKg: s.nextPrice,
        sameDayPricePerKg: s.samePrice,
        sameDayAvailable: s.sameAvail,
        minWeightKg: s.minWeight,
        turnaroundHours: s.turnaround,
        popular: s.popular,
        features: s.features,
        featuresTh: (s.features || []).map(f => FEATURE_TH_MAP[f] || f)
      })),
      orders: localOrders,
      incidents: [],
      customers: localCustomers,
      settings: {
        categories: [
          { id: 'laundry_by_weight', name: 'Laundry by Weight (KG)', nameTh: 'ซัก อบ รีด ตามน้ำหนัก (กิโลกรัม)', icon: 'scale', badge: '🧺 By Weight (KG)', pricingType: 'weight', description: 'Everyday casual clothes, gym wear, shirts, socks, and garments billed transparently by digital certified scale weight.', descriptionTh: 'เสื้อผ้าทั่วไป ชุดลำลอง เสื้อยืด กางเกง ถุงเท้า คิดราคาโปร่งใสตามน้ำหนักจริงบนตาชั่งดิจิทัล', displayOrder: 1 },
          { id: 'bedding_linens', name: 'Bedding, Linens & Comforters', nameTh: 'เครื่องนอนและผ้านวม (คิดเป็นชิ้น)', icon: 'bed', badge: '🛏️ Per Piece / Item', pricingType: 'piece', description: 'Bulky bedsheets, duvet covers, comforters, pillowcases, and blankets washed in heavy-duty commercial machines with hypoallergenic sanitization.', descriptionTh: 'ผ้าปูที่นอน ปลอกผ้านวม ผ้านวม ปลอกหมอน และผ้าห่มหนา ซักด้วยเครื่องซักผ้าขนาดใหญ่มาตรฐานสากล พร้อมอบฆ่าเชื้อ', displayOrder: 2 }
        ],
        lineOaId: '@nonamelaundry',
        whatsappNumber: '@nonamelaundry',
        supportEmail: 'nonamelaundrybooking@gmail.com'
      }
    });
  }
});

// 3. Services API
app.get('/api/services', async (req, res) => {
  try {
    const result = await query('SELECT * FROM services ORDER BY price_per_kg ASC');
    res.json(result.rows.map(mapService));
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/services:', err.message);
    res.json(initialServices.map(s => ({
      id: s.id,
      categoryId: s.categoryId,
      pricingType: s.pricingType,
      name: s.name,
      nameTh: s.nameTh,
      description: s.description,
      unit: s.unit,
      pricePerKg: s.stdPrice,
      standardPricePerKg: s.stdPrice,
      nextDayPricePerKg: s.nextPrice,
      sameDayPricePerKg: s.samePrice,
      sameDayAvailable: s.sameAvail,
      minWeightKg: s.minWeight,
      turnaroundHours: s.turnaround,
      popular: s.popular,
      features: s.features
    })));
  }
});

app.post('/api/services', requireAdminAuth, async (req, res) => {
  try {
    const s = req.body;
    const id = s.id || (s.name.toLowerCase().replace(/[^a-z0-9]/g, '_') + '_' + Math.floor(Math.random() * 1000));
    const stdPrice = Number(s.standardPricePerKg || s.pricePerKg) || 70;
    const nextPrice = Number(s.nextDayPricePerKg) || Math.round(stdPrice * 1.3);
    const samePrice = Number(s.sameDayPricePerKg) || Math.round(stdPrice * 1.75);
    const sameAvail = s.sameDayAvailable !== undefined ? Boolean(s.sameDayAvailable) : true;
    const categoryId = s.categoryId || s.category || 'laundry_by_weight';
    const pricingType = s.pricingType || (s.unit === 'piece' ? 'piece' : 'weight');
    const unit = s.unit || (pricingType === 'piece' ? 'piece' : 'KG');

    const result = await query(`
      INSERT INTO services (id, name, name_th, description, unit, price_per_kg, standard_price_per_kg, next_day_price_per_kg, same_day_price_per_kg, same_day_available, min_weight_kg, turnaround_hours, popular, features, category_id, pricing_type)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      RETURNING *
    `, [
      id,
      s.name.trim(),
      s.nameTh ? s.nameTh.trim() : s.name.trim(),
      s.description || '',
      unit,
      stdPrice,
      stdPrice,
      nextPrice,
      samePrice,
      sameAvail,
      Number(s.minWeightKg) || 1.0,
      Number(s.turnaroundHours) || 48,
      Boolean(s.popular),
      JSON.stringify(Array.isArray(s.features) ? s.features : []),
      categoryId,
      pricingType
    ]);
    syncServicesToTlsCloud(query, mapService).catch(syncErr => {
      console.warn('[TLS-SYNC] Service sync warning:', syncErr.message);
    });
    res.status(201).json(mapService(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch update services
app.put('/api/services', requireAdminAuth, async (req, res) => {
  try {
    const servicesList = req.body;
    if (!Array.isArray(servicesList)) {
      return res.status(400).json({ error: 'Expected an array of services' });
    }

    for (const s of servicesList) {
      if (!s || !s.id) continue;
      const stdPrice = s.standardPricePerKg !== undefined ? Number(s.standardPricePerKg) : (s.pricePerKg !== undefined ? Number(s.pricePerKg) : null);
      const nextPrice = s.nextDayPricePerKg !== undefined ? Number(s.nextDayPricePerKg) : null;
      const samePrice = s.sameDayPricePerKg !== undefined ? Number(s.sameDayPricePerKg) : null;
      const sameAvail = s.sameDayAvailable !== undefined ? Boolean(s.sameDayAvailable) : null;
      const catId = s.categoryId || s.category || null;
      const pType = s.pricingType || (s.unit === 'piece' ? 'piece' : (s.unit === 'KG' ? 'weight' : null));

      await query(`
        UPDATE services
        SET name = COALESCE($1, name),
            name_th = COALESCE($2, name_th),
            description = COALESCE($3, description),
            price_per_kg = COALESCE($4, price_per_kg),
            standard_price_per_kg = COALESCE($4, standard_price_per_kg),
            next_day_price_per_kg = COALESCE($5, next_day_price_per_kg),
            same_day_price_per_kg = COALESCE($6, same_day_price_per_kg),
            same_day_available = COALESCE($7, same_day_available),
            min_weight_kg = COALESCE($8, min_weight_kg),
            turnaround_hours = COALESCE($9, turnaround_hours),
            popular = COALESCE($10, popular),
            features = COALESCE($11::jsonb, features),
            category_id = COALESCE($12, category_id),
            pricing_type = COALESCE($13, pricing_type),
            unit = COALESCE($14, unit),
            updated_at = NOW()
        WHERE id = $15
      `, [
        s.name !== undefined ? s.name.trim() : null,
        s.nameTh !== undefined ? s.nameTh.trim() : null,
        s.description !== undefined ? s.description.trim() : null,
        stdPrice,
        nextPrice,
        samePrice,
        sameAvail,
        s.minWeightKg !== undefined ? Math.max(1, Number(s.minWeightKg)) : null,
        s.turnaroundHours !== undefined ? Number(s.turnaroundHours) : null,
        s.popular !== undefined ? Boolean(s.popular) : null,
        s.features !== undefined ? JSON.stringify(s.features) : null,
        catId,
        pType,
        s.unit || null,
        s.id
      ]);
    }

    const updated = await query('SELECT * FROM services ORDER BY price_per_kg ASC');
    console.log(`[POSTGRES] Batch updated ${servicesList.length} services successfully.`);
    syncServicesToTlsCloud(query, mapService).catch(syncErr => {
      console.warn('[TLS-SYNC] Service sync warning:', syncErr.message);
    });
    res.json(updated.rows.map(mapService));
  } catch (err) {
    console.error('[POSTGRES ERROR] Batch services update failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/services/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const s = req.body;
    const stdPrice = s.standardPricePerKg !== undefined ? Number(s.standardPricePerKg) : (s.pricePerKg !== undefined ? Number(s.pricePerKg) : null);
    const nextPrice = s.nextDayPricePerKg !== undefined ? Number(s.nextDayPricePerKg) : null;
    const samePrice = s.sameDayPricePerKg !== undefined ? Number(s.sameDayPricePerKg) : null;
    const sameAvail = s.sameDayAvailable !== undefined ? Boolean(s.sameDayAvailable) : null;
    const categoryId = s.categoryId || s.category || null;
    const pricingType = s.pricingType || (s.unit === 'piece' ? 'piece' : (s.pricingType ? s.pricingType : null));
    const unit = s.unit || (pricingType === 'piece' ? 'piece' : (s.unit ? s.unit : null));

    const result = await query(`
      UPDATE services
      SET name = COALESCE($1, name),
          name_th = COALESCE($2, name_th),
          description = COALESCE($3, description),
          price_per_kg = COALESCE($4, price_per_kg),
          standard_price_per_kg = COALESCE($4, standard_price_per_kg),
          next_day_price_per_kg = COALESCE($5, next_day_price_per_kg),
          same_day_price_per_kg = COALESCE($6, same_day_price_per_kg),
          same_day_available = COALESCE($7, same_day_available),
          min_weight_kg = COALESCE($8, min_weight_kg),
          turnaround_hours = COALESCE($9, turnaround_hours),
          popular = COALESCE($10, popular),
          features = COALESCE($11::jsonb, features),
          category_id = COALESCE($12, category_id),
          pricing_type = COALESCE($13, pricing_type),
          unit = COALESCE($14, unit),
          updated_at = NOW()
      WHERE id = $15
      RETURNING *
    `, [
      s.name !== undefined ? s.name.trim() : null,
      s.nameTh !== undefined ? s.nameTh.trim() : null,
      s.description !== undefined ? s.description.trim() : null,
      stdPrice,
      nextPrice,
      samePrice,
      sameAvail,
      s.minWeightKg !== undefined ? Math.max(1, Number(s.minWeightKg)) : null,
      s.turnaroundHours !== undefined ? Number(s.turnaroundHours) : null,
      s.popular !== undefined ? Boolean(s.popular) : null,
      s.features !== undefined ? JSON.stringify(s.features) : null,
      categoryId,
      pricingType,
      unit,
      id
    ]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Service not found' });
    }
    console.log(`[POSTGRES] Service '${id}' updated: std=${stdPrice}, next=${nextPrice}, same=${samePrice}`);
    syncServicesToTlsCloud(query, mapService).catch(syncErr => {
      console.warn('[TLS-SYNC] Service sync warning:', syncErr.message);
    });
    res.json(mapService(result.rows[0]));
  } catch (err) {
    console.error(`[POSTGRES ERROR] Updating service '${req.params.id}':`, err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/services/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM services WHERE id = $1', [id]);
    syncServicesToTlsCloud(query, mapService).catch(syncErr => {
      console.warn('[TLS-SYNC] Service sync warning:', syncErr.message);
    });
    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Orders API
let lastOrdersDbWarn = 0;
app.get('/api/orders', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    await pullTlsJobsToNoname(query, mapOrder, (u) => { localOrders = u; saveLocalOrders(u); }).catch(() => {});
    const result = await query('SELECT * FROM orders ORDER BY created_at DESC');
    const dbOrders = result.rows.map(mapOrder);
    return res.json(dbOrders);
  } catch (err) {
    if (Date.now() - lastOrdersDbWarn > 60000) {
      console.warn('[SERVER] PostgreSQL query fallback for /api/orders (throttled):', err.message);
      lastOrdersDbWarn = Date.now();
    }
    res.json(localOrders);
  }
});

app.delete('/api/orders/:id', async (req, res) => {
  try {
    const { id } = req.params;
    try {
      await query('DELETE FROM orders WHERE id = $1', [id]);
    } catch (pgErr) {}
    localOrders = (localOrders || []).filter(o => o && o.id !== id);
    saveLocalOrders(localOrders);
    deleteOrderFromTlsCloud(id).catch(() => {});
    res.json({ success: true, deletedId: id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  try {
    const result = await query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    if (result.rows.length > 0) {
      return res.json(mapOrder(result.rows[0]));
    }
    const found = localOrders.find(o => o.id === req.params.id);
    if (found) return res.json(found);
    return res.status(404).json({ error: 'Order not found' });
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/orders/:id:', err.message);
    const found = localOrders.find(o => o.id === req.params.id);
    if (found) return res.json(found);
    res.status(404).json({ error: 'Order not found' });
  }
});

// syncOrderToTlsCloud is provided by ./tlsCloudSync

app.post('/api/orders', async (req, res) => {
  const o = req.body;
  const trackingNumber = o.id || ('NNL-' + Math.floor(1000 + Math.random() * 9000) + '-BK');
  const now = new Date();
  const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);

  // Auto-save customer info in CRM system on every booking
  const autoSavedCustomer = await autoSaveCustomerFromOrder(o);

  const initialTimeline = o.timeline && o.timeline.length > 0 ? o.timeline : [
    {
      status: o.status || 'TBA',
      timestamp: timestampStr,
      note: `Booking created online via ${(o.contactChannel || 'online').toUpperCase()}. Details to be confirmed with customer.`
    }
  ];

  const localOrderObj = {
    id: trackingNumber,
    customerId: autoSavedCustomer?.id || o.customerId || null,
    firstName: o.firstName || autoSavedCustomer?.firstName || null,
    lastName: o.lastName || autoSavedCustomer?.lastName || null,
    customerName: o.customerName || (autoSavedCustomer ? autoSavedCustomer.fullName : 'Online Customer'),
    contactChannel: o.contactChannel || 'online',
    contactValue: o.contactValue || '',
    email: o.email || '',
    serviceId: o.serviceId || 'wash_fold',
    serviceName: o.serviceName || 'Wash / Fold',
    district: o.district || 'Watthana',
    condoName: o.condoName || '',
    roomNumber: o.roomNumber || '',
    leaveWithJuristic: Boolean(o.leaveWithJuristic),
    estimatedWeightKg: o.estimatedWeightKg !== undefined ? Number(o.estimatedWeightKg) : 5.0,
    actualWeightKg: o.actualWeightKg !== undefined && o.actualWeightKg !== null ? Number(o.actualWeightKg) : null,
    minWeightAppliedKg: Number(o.minWeightAppliedKg) || 5.0,
    pricePerKg: Number(o.pricePerKg) || 70,
    totalPrice: Number(o.totalPrice) || 350,
    turnaroundSpeed: o.turnaroundSpeed || 'standard_48h',
    status: o.status || 'TBA',
    paymentStatus: o.paymentStatus || 'PENDING',
    paymentMethod: o.paymentMethod || null,
    paymentRef: o.paymentRef || null,
    tagNumber: o.tagNumber || 'TAG-PENDING',
    pickupDate: o.pickupDate || now.toISOString().split('T')[0],
    pickupTime: o.pickupTime || '10:30 - 12:30 (Morning)',
    deliveryDate: o.deliveryDate || 'Scheduled in 2 Days (Standard)',
    deliveryTime: o.deliveryTime || '16:00 - 18:00 (Early Evening)',
    specialInstructions: o.specialInstructions || '',
    agreedTerms: Boolean(o.agreedTerms),
    cashlessPolicyAcknowledged: Boolean(o.cashlessPolicyAcknowledged),
    timeline: initialTimeline,
    createdAt: now.toISOString(),
    postalCode: o.postalCode || '10110',
    deliveryFee: Number(o.deliveryFee) || 0,
    quantity: o.quantity !== undefined && o.quantity !== null ? Number(o.quantity) : 1,
    unit: o.unit || 'KG',
    categoryId: o.categoryId || 'laundry_by_weight',
    items: o.items || [],
    assignedRider: o.assignedRider || null,
    billingSentAt: o.billingSentAt || null
  };

  try {
    const result = await query(`
      INSERT INTO orders (
        id, customer_name, contact_channel, contact_value, email,
        service_id, service_name, district, condo_name, room_number,
        leave_with_juristic, estimated_weight_kg, actual_weight_kg,
        min_weight_applied_kg, price_per_kg, total_price, turnaround_speed, status,
        payment_status, payment_method, payment_ref, tag_number,
        pickup_date, pickup_time, delivery_date, delivery_time,
        special_instructions, agreed_terms, cashless_policy_acknowledged,
        timeline, created_at, postal_code, delivery_fee,
        quantity, unit, category_id, items,
        customer_id, first_name, last_name,
        assigned_rider, billing_sent_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
        $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33,
        $34, $35, $36, $37, $38, $39, $40, $41, $42
      )
      RETURNING *
    `, [
      trackingNumber,
      o.customerName,
      o.contactChannel,
      o.contactValue,
      o.email || null,
      o.serviceId || null,
      o.serviceName || 'Wash / Fold',
      o.district || null,
      o.condoName || null,
      o.roomNumber || null,
      Boolean(o.leaveWithJuristic),
      Number(o.estimatedWeightKg) || 0,
      o.actualWeightKg !== undefined && o.actualWeightKg !== null ? Number(o.actualWeightKg) : null,
      Number(o.minWeightAppliedKg) || 5.0,
      Number(o.pricePerKg) || 70,
      Number(o.totalPrice) || 0,
      o.turnaroundSpeed || 'standard_48h',
      o.status || 'TBA',
      o.paymentStatus || 'PENDING',
      o.paymentMethod || null,
      o.paymentRef || null,
      o.tagNumber || 'TAG-PENDING',
      o.pickupDate || null,
      o.pickupTime || null,
      o.deliveryDate || 'Scheduled (24-48h)',
      o.deliveryTime || 'TBD',
      o.specialInstructions || '',
      Boolean(o.agreedTerms),
      Boolean(o.cashlessPolicyAcknowledged),
      JSON.stringify(initialTimeline),
      now,
      o.postalCode || '10110',
      Number(o.deliveryFee) || 0,
      o.quantity !== undefined && o.quantity !== null ? Number(o.quantity) : (Number(o.actualWeightKg) || Number(o.estimatedWeightKg) || 1),
      o.unit || 'KG',
      o.categoryId || 'laundry_by_weight',
      JSON.stringify(o.items || []),
      localOrderObj.customerId || null,
      localOrderObj.firstName || null,
      localOrderObj.lastName || null,
      o.assignedRider || null,
      o.billingSentAt || null
    ]);

    const createdOrder = mapOrder(result.rows[0]);
    localOrders = [createdOrder, ...localOrders.filter(x => x.id !== createdOrder.id)];
    saveLocalOrders(localOrders);

    // Asynchronously dispatch email notification to business inbox (non-blocking)
    const originUrl = req.headers.origin || (req.get('host') ? `${req.protocol}://${req.get('host')}` : '');
    sendBookingNotificationEmail({ ...createdOrder, originUrl }).catch(mailErr => {
      console.error('[MAILER] Background notification error:', mailErr);
    });

    // Asynchronously sync booking to TLS Cloud All Jobs (Status: TBA)
    syncOrderToTlsCloud(createdOrder, req.headers).catch(syncErr => {
      console.error('[BOOKING SYNC] Async error:', syncErr.message);
    });

    res.status(201).json(createdOrder);
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/orders (persisting locally):', err.message);
    localOrders = [localOrderObj, ...localOrders.filter(x => x.id !== localOrderObj.id)];
    saveLocalOrders(localOrders);

    const originUrl = req.headers.origin || (req.get('host') ? `${req.protocol}://${req.get('host')}` : '');
    sendBookingNotificationEmail({ ...localOrderObj, originUrl }).catch(mailErr => {
      console.error('[MAILER] Background notification error:', mailErr);
    });

    // Asynchronously sync booking to TLS Cloud All Jobs (Status: TBA)
    syncOrderToTlsCloud(localOrderObj, req.headers).catch(syncErr => {
      console.error('[BOOKING SYNC] Async error:', syncErr.message);
    });

    res.status(201).json(localOrderObj);
  }
});

const handleOrderStatusUpdate = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      newStatus,
      status,
      note,
      actualWeightKg,
      tagNumber,
      serviceId,
      serviceName,
      turnaroundSpeed,
      pricePerKg,
      minWeightAppliedKg,
      totalPrice,
      deliveryDate,
      deliveryTime,
      serviceUpdates
    } = req.body;

    let currentOrder = null;
    let fromDb = false;

    try {
      const existingRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
      if (existingRes.rows.length > 0) {
        currentOrder = existingRes.rows[0];
        fromDb = true;
      }
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL query fallback for handleOrderStatusUpdate:', dbErr.message);
    }

    if (!currentOrder) {
      const found = localOrders.find(o => o.id === id);
      if (found) {
        currentOrder = found;
      }
    }

    if (!currentOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);

    const sUpdates = serviceUpdates || {};
    const targetStatus = newStatus || status || currentOrder.status;
    const targetServiceId = serviceId || sUpdates.serviceId || currentOrder.service_id || currentOrder.serviceId;
    const targetServiceName = serviceName || sUpdates.serviceName || currentOrder.service_name || currentOrder.serviceName;
    const targetTurnaround = turnaroundSpeed || sUpdates.turnaroundSpeed || currentOrder.turnaround_speed || currentOrder.turnaroundSpeed;
    const targetPricePerKg = (pricePerKg !== undefined && pricePerKg !== null) ? Number(pricePerKg) : (sUpdates.pricePerKg !== undefined ? Number(sUpdates.pricePerKg) : Number(currentOrder.price_per_kg || currentOrder.pricePerKg || 70));
    const targetMinWeight = (minWeightAppliedKg !== undefined && minWeightAppliedKg !== null) ? Number(minWeightAppliedKg) : (sUpdates.minWeightAppliedKg !== undefined ? Number(sUpdates.minWeightAppliedKg) : Number(currentOrder.min_weight_applied_kg || currentOrder.minWeightAppliedKg || 5.0));
    const targetQuantity = (req.body.quantity !== undefined && req.body.quantity !== null) ? Number(req.body.quantity) : (currentOrder.quantity || 1);
    const targetUnit = req.body.unit || sUpdates.unit || currentOrder.unit || 'KG';
    const targetCategoryId = req.body.categoryId || sUpdates.categoryId || currentOrder.category_id || currentOrder.categoryId || 'laundry_by_weight';

    let updatedActualKg = currentOrder.actual_weight_kg !== undefined ? currentOrder.actual_weight_kg : currentOrder.actualWeightKg;
    if (actualWeightKg !== undefined && actualWeightKg !== null && actualWeightKg !== '') {
      updatedActualKg = Number(actualWeightKg);
    } else if (sUpdates.actualWeightKg !== undefined && sUpdates.actualWeightKg !== null && sUpdates.actualWeightKg !== '') {
      updatedActualKg = Number(sUpdates.actualWeightKg);
    }

    const targetItems = Array.isArray(sUpdates.items) && sUpdates.items.length > 0
      ? sUpdates.items
      : (Array.isArray(currentOrder.items) ? currentOrder.items : []);

    const effectiveKg = (updatedActualKg !== null && updatedActualKg !== undefined) ? updatedActualKg : Number(currentOrder.estimated_weight_kg || currentOrder.estimatedWeightKg || 5.0);
    const billableKg = Math.max(effectiveKg, targetMinWeight);

    let calculatedTotal = 0;
    if (targetItems.length > 0) {
      calculatedTotal = targetItems.reduce((acc, it) => acc + (Number(it.subtotal) || 0), 0);
    } else {
      calculatedTotal = targetUnit === 'piece' 
        ? Math.round((Number(targetQuantity) || 1) * targetPricePerKg)
        : Math.round(billableKg * targetPricePerKg);
    }

    const currentDeliveryFee = Number(sUpdates.deliveryFee !== undefined ? sUpdates.deliveryFee : (currentOrder.delivery_fee !== undefined ? currentOrder.delivery_fee : (currentOrder.deliveryFee || 0)));
    const finalTotalPrice = (totalPrice !== undefined && totalPrice !== null)
      ? Number(totalPrice)
      : (sUpdates.totalPrice !== undefined ? Number(sUpdates.totalPrice) : (calculatedTotal + currentDeliveryFee));

    const updatedTagNumber = (tagNumber && tagNumber.trim()) ? tagNumber.trim() : ((sUpdates.tagNumber && sUpdates.tagNumber.trim()) ? sUpdates.tagNumber.trim() : (currentOrder.tag_number || currentOrder.tagNumber));
    const targetDeliveryDate = deliveryDate || sUpdates.deliveryDate || currentOrder.delivery_date || currentOrder.deliveryDate;
    const targetDeliveryTime = deliveryTime || sUpdates.deliveryTime || currentOrder.delivery_time || currentOrder.deliveryTime;

    const targetAssignedRider = req.body.assignedRider !== undefined
      ? req.body.assignedRider
      : (sUpdates.assignedRider !== undefined ? sUpdates.assignedRider : (currentOrder.assigned_rider !== undefined ? currentOrder.assigned_rider : currentOrder.assignedRider));
    
    let targetBillingSentAt = req.body.billingSentAt !== undefined
      ? req.body.billingSentAt
      : (sUpdates.billingSentAt !== undefined ? sUpdates.billingSentAt : (currentOrder.billing_sent_at !== undefined ? currentOrder.billing_sent_at : currentOrder.billingSentAt));
    if (['TBA', 'SCHEDULED', 'CANCELLED'].includes(targetStatus)) {
      targetBillingSentAt = null;
    } else if (['BILLING', 'IN_PROCESS', 'WASHING_DRYING', 'IRONING_FOLDING', 'QUALITY_CHECK', 'READY_FOR_DELIVERY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED'].includes(targetStatus) && !targetBillingSentAt) {
      targetBillingSentAt = now.toISOString();
    }

    const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
    const newTimelineEvent = {
      status: targetStatus,
      timestamp: timestampStr,
      note: note || (`Order updated to ${targetStatus.replace(/_/g, ' ')}.`)
    };
    const updatedTimeline = [...currentTimeline, newTimelineEvent];

    if (fromDb) {
      try {
        const result = await query(`
          UPDATE orders
          SET status = $1,
              actual_weight_kg = $2,
              total_price = $3,
              tag_number = $4,
              service_id = $5,
              service_name = $6,
              turnaround_speed = $7,
              price_per_kg = $8,
              min_weight_applied_kg = $9,
              delivery_date = $10,
              delivery_time = $11,
              timeline = $12,
              quantity = $13,
              unit = $14,
              category_id = $15,
              items = $16,
              assigned_rider = $17,
              billing_sent_at = $18,
              updated_at = NOW()
          WHERE id = $19
          RETURNING *
        `, [
          targetStatus,
          updatedActualKg,
          finalTotalPrice,
          updatedTagNumber,
          targetServiceId,
          targetServiceName,
          targetTurnaround,
          targetPricePerKg,
          targetMinWeight,
          targetDeliveryDate,
          targetDeliveryTime,
          JSON.stringify(updatedTimeline),
          targetQuantity,
          targetUnit,
          targetCategoryId,
          JSON.stringify(targetItems),
          targetAssignedRider || null,
          targetBillingSentAt || null,
          id
        ]);

        const mapped = mapOrder(result.rows[0]);
        const locIdx = localOrders.findIndex(o => o.id === id);
        if (locIdx !== -1) localOrders[locIdx] = mapped;
        else localOrders.unshift(mapped);
        saveLocalOrders(localOrders);

        syncOrderToTlsCloud(mapped).catch(syncErr => {
          console.warn('[TLS-SYNC] Status update sync warning:', syncErr.message);
        });

        return res.json(mapped);
      } catch (dbUpdateErr) {
        console.warn('[SERVER] PostgreSQL update failed in handleOrderStatusUpdate, falling back to local:', dbUpdateErr.message);
      }
    }

    const updatedLocalOrder = {
      ...currentOrder,
      status: targetStatus,
      actualWeightKg: updatedActualKg,
      totalPrice: finalTotalPrice,
      tagNumber: updatedTagNumber,
      serviceId: targetServiceId,
      serviceName: targetServiceName,
      turnaroundSpeed: targetTurnaround,
      pricePerKg: targetPricePerKg,
      minWeightAppliedKg: targetMinWeight,
      deliveryDate: targetDeliveryDate,
      deliveryTime: targetDeliveryTime,
      timeline: updatedTimeline,
      quantity: targetQuantity,
      unit: targetUnit,
      categoryId: targetCategoryId,
      items: targetItems,
      assignedRider: targetAssignedRider || null,
      billingSentAt: targetBillingSentAt ? new Date(targetBillingSentAt).toISOString() : null,
      updatedAt: now.toISOString()
    };

    const locIdx = localOrders.findIndex(o => o.id === id);
    if (locIdx !== -1) {
      localOrders[locIdx] = updatedLocalOrder;
    } else {
      localOrders.unshift(updatedLocalOrder);
    }
    saveLocalOrders(localOrders);

    syncOrderToTlsCloud(updatedLocalOrder).catch(syncErr => {
      console.warn('[TLS-SYNC] Status update local sync warning:', syncErr.message);
    });

    res.json(updatedLocalOrder);
  } catch (err) {
    console.error('Error updating order status:', err);
    res.status(500).json({ error: err.message });
  }
};

app.patch('/api/orders/:id/status', handleOrderStatusUpdate);
app.put('/api/orders/:id/status', handleOrderStatusUpdate);

// Send Confirmed Billing & Payment Link to Customer
app.post('/api/orders/:id/send-billing', async (req, res) => {
  try {
    const { id } = req.params;
    const { recipientEmail, actualWeightKg, totalPrice, serviceName, items, note } = req.body || {};

    let order = null;
    let fromDb = false;
    try {
      const dbRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
      if (dbRes.rows.length > 0) {
        order = mapOrder(dbRes.rows[0]);
        fromDb = true;
      }
    } catch (e) {
      console.warn('[SERVER] PostgreSQL query fallback in /api/orders/:id/send-billing:', e.message);
    }

    if (!order) {
      order = localOrders.find(o => o.id === id);
    }
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Overlay any freshly entered values from the admin modal
    if (actualWeightKg !== undefined && actualWeightKg !== null) order.actualWeightKg = Number(actualWeightKg);
    if (totalPrice !== undefined && totalPrice !== null) order.totalPrice = Number(totalPrice);
    if (serviceName) order.serviceName = serviceName;
    if (items && Array.isArray(items)) order.items = items;
    if (recipientEmail) order.email = recipientEmail;

    const targetEmail = (recipientEmail || order.email || '').trim();
    if (!targetEmail || !targetEmail.includes('@') || targetEmail.includes('@customer.local')) {
      return res.status(400).json({
        success: false,
        error: 'Customer does not have a valid email address configured. Please enter or update the email address before sending the invoice.'
      });
    }

    const now = new Date();

    // Dispatch the confirmed billing email
    const originUrl = req.headers.origin || (req.get('host') ? `${req.protocol}://${req.get('host')}` : '');
    const emailRes = await sendConfirmedBillingEmail({ ...order, originUrl }, targetEmail);

    if (!emailRes.sent) {
      console.warn(`[SERVER] Failed to dispatch invoice email for ${id} to ${targetEmail}:`, emailRes.error);
      const failNote = `Failed to send Official Tax Invoice via Email to ${targetEmail}: ${emailRes.error || 'Mail server error'}`;
      const failTimelineEntry = { status: order.status || 'BILLING', timestamp: now.toISOString(), note: failNote };
      order.timeline = [...(order.timeline || []), failTimelineEntry];

      if (fromDb) {
        try {
          await query(`
            UPDATE orders
            SET timeline = $1,
                updated_at = NOW()
            WHERE id = $2
          `, [JSON.stringify(order.timeline), id]);
        } catch (dbErr) {
          console.warn('[SERVER] Could not update timeline in Postgres on failure:', dbErr.message);
        }
      }

      return res.status(502).json({
        success: false,
        error: emailRes.error || 'Failed to dispatch email via mail server'
      });
    }

    // Only update billingSentAt and billingChannel on CONFIRMED successful dispatch
    const billingSentAt = now.toISOString();
    const billingChannel = 'EMAIL';
    const nextStatus = (order.status === 'TBA' || order.status === 'SCHEDULED' || !order.status) ? 'BILLING' : order.status;
    order.status = nextStatus;
    order.billingSentAt = billingSentAt;
    order.billingChannel = billingChannel;

    // Audit log
    const auditNote = note || `Admin sent Official Tax Invoice & Cashless Payment Link to customer (${targetEmail}) for ฿${order.totalPrice} THB via Email.`;
    const timelineEntry = { status: nextStatus, timestamp: now.toISOString(), note: auditNote };
    order.timeline = [...(order.timeline || []), timelineEntry];

    if (fromDb) {
      try {
        await query(`
          UPDATE orders
          SET status = $1,
              actual_weight_kg = $2,
              total_price = $3,
              billing_sent_at = $4,
              billing_channel = $5,
              timeline = $6,
              updated_at = NOW()
          WHERE id = $7
        `, [nextStatus, order.actualWeightKg ?? null, order.totalPrice ?? 0, billingSentAt, billingChannel, JSON.stringify(order.timeline), id]);
      } catch (dbErr) {
        console.warn('[SERVER] Could not update billing_sent_at in Postgres:', dbErr.message);
      }
    }

    const locIdx = localOrders.findIndex(o => o.id === id);
    if (locIdx !== -1) {
      localOrders[locIdx] = { ...localOrders[locIdx], ...order, billingSentAt, billingChannel };
      saveLocalOrders(localOrders);
    }

    syncOrderToTlsCloud(order).catch(() => {});

    res.json({
      success: true,
      billingSentAt,
      billingChannel,
      order,
      messageId: emailRes.messageId,
      recipients: emailRes.recipients
    });
  } catch (err) {
    console.error('[SERVER] Failed to send confirmed billing email:', err);
    res.status(500).json({ error: err.message });
  }
});

// Record that invoice was dispatched via WhatsApp, LINE, Email, etc.
app.post('/api/orders/:id/record-invoice-sent', async (req, res) => {
  try {
    const { id } = req.params;
    const { channel = 'WHATSAPP', note } = req.body || {};

    let order = null;
    let fromDb = false;
    try {
      const dbRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
      if (dbRes.rows.length > 0) {
        order = mapOrder(dbRes.rows[0]);
        fromDb = true;
      }
    } catch (e) {
      console.warn('[SERVER] PostgreSQL query fallback in /api/orders/:id/record-invoice-sent:', e.message);
    }

    if (!order) {
      order = localOrders.find(o => o.id === id);
    }
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const now = new Date();
    const billingSentAt = now.toISOString();
    const billingChannel = String(channel).toUpperCase();
    const nextStatus = (order.status === 'TBA' || order.status === 'SCHEDULED' || !order.status) ? 'BILLING' : order.status;
    order.status = nextStatus;
    order.billingSentAt = billingSentAt;
    order.billingChannel = billingChannel;

    const auditNote = note || `Official Tax Invoice & Cashless Payment Link dispatched to customer via ${billingChannel} (Total: ฿${order.totalPrice || 0} THB).`;
    const timelineEntry = { status: nextStatus, timestamp: billingSentAt, note: auditNote };
    order.timeline = [...(order.timeline || []), timelineEntry];

    if (fromDb) {
      try {
        await query(`
          UPDATE orders
          SET status = $1,
              billing_sent_at = $2,
              billing_channel = $3,
              timeline = $4,
              updated_at = NOW()
          WHERE id = $5
        `, [nextStatus, billingSentAt, billingChannel, JSON.stringify(order.timeline), id]);
      } catch (dbErr) {
        console.warn('[SERVER] Could not update billing_sent_at in Postgres:', dbErr.message);
      }
    }

    const locIdx = localOrders.findIndex(o => o.id === id);
    if (locIdx !== -1) {
      localOrders[locIdx] = { ...localOrders[locIdx], ...order, billingSentAt, billingChannel };
      saveLocalOrders(localOrders);
    }

    syncOrderToTlsCloud(order).catch(() => {});

    res.json({
      success: true,
      billingSentAt,
      billingChannel,
      order
    });
  } catch (err) {
    console.error('[SERVER] Failed to record invoice sent:', err);
    res.status(500).json({ error: err.message });
  }
});

const handleOrderPayment = async (req, res) => {
  try {
    const { id } = req.params;
    const { paymentMethod = 'PromptPay QR', transactionRef = '', paymentRef = '' } = req.body;

    let currentOrder = null;
    let fromDb = false;

    try {
      const existingRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
      if (existingRes.rows.length > 0) {
        currentOrder = existingRes.rows[0];
        fromDb = true;
      }
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL query fallback for handleOrderPayment:', dbErr.message);
    }

    if (!currentOrder) {
      const found = localOrders.find(o => o.id === id);
      if (found) currentOrder = found;
    }

    if (!currentOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);
    const ref = paymentRef || transactionRef || ('TXN-' + Math.floor(100000 + Math.random() * 900000));
    const receiptNumber = `RCP-${id}`;
    const currentOrderStatus = currentOrder.status || 'BILLING';
    const nextOrderStatus = currentOrderStatus === 'BILLING' ? 'IN_PROCESS' : currentOrderStatus;

    const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
    const newTimelineEvent = {
      status: nextOrderStatus,
      timestamp: timestampStr,
      note: `Cashless payment verified via 3rd-Party Gateway (${paymentMethod}). Ref: ${ref}. Official Receipt #${receiptNumber} issued for ฿${currentOrder.total_price || currentOrder.totalPrice} THB.`
    };
    const updatedTimeline = [...currentTimeline, newTimelineEvent];

    if (fromDb) {
      try {
        const result = await query(`
          UPDATE orders
          SET status = $1,
              payment_status = 'PAID',
              payment_method = $2,
              payment_ref = $3,
              timeline = $4,
              updated_at = NOW()
          WHERE id = $5
          RETURNING *
        `, [
          nextOrderStatus,
          paymentMethod,
          ref,
          JSON.stringify(updatedTimeline),
          id
        ]);

        const mapped = mapOrder(result.rows[0]);
        mapped.receiptNumber = receiptNumber;
        const locIdx = localOrders.findIndex(o => o.id === id);
        if (locIdx !== -1) localOrders[locIdx] = mapped;
        else localOrders.unshift(mapped);
        saveLocalOrders(localOrders);

        // Automatically issue & send Official Receipt email
        sendOfficialReceiptEmail(mapped).catch(err =>
          console.warn('[MAILER] Non-blocking receipt email warning:', err.message)
        );

        syncOrderToTlsCloud(mapped).catch(syncErr => {
          console.warn('[TLS-SYNC] Payment sync warning:', syncErr.message);
        });

        return res.json(mapped);
      } catch (dbErr) {
        console.warn('[SERVER] PostgreSQL update failed for payment, fallback to local:', dbErr.message);
      }
    }

    const updatedLocal = {
      ...currentOrder,
      status: nextOrderStatus,
      paymentStatus: 'PAID',
      paymentMethod,
      paymentRef: ref,
      receiptNumber,
      timeline: updatedTimeline,
      updatedAt: now.toISOString()
    };
    const locIdx = localOrders.findIndex(o => o.id === id);
    if (locIdx !== -1) localOrders[locIdx] = updatedLocal;
    else localOrders.unshift(updatedLocal);
    saveLocalOrders(localOrders);

    sendOfficialReceiptEmail(updatedLocal).catch(err =>
      console.warn('[MAILER] Non-blocking receipt email warning:', err.message)
    );

    syncOrderToTlsCloud(updatedLocal).catch(() => {});

    res.json(updatedLocal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

app.patch('/api/orders/:id/pay', handleOrderPayment);
app.put('/api/orders/:id/pay', handleOrderPayment);
app.put('/api/orders/:id/paid', handleOrderPayment);

// ============================================================================
// BEAM CHECKOUT (THAILAND) V1 PAYMENT LINKS & WEBHOOK INTEGRATION
// ============================================================================
let cachedBeamConfig = null;
let cachedBeamConfigAt = 0;
const activeBeamRefsByOrder = new Map(); // orderId -> Set<refId>

function registerBeamRef(orderId, refId) {
  if (!orderId || !refId) return;
  if (!activeBeamRefsByOrder.has(orderId)) {
    activeBeamRefsByOrder.set(orderId, new Set());
  }
  activeBeamRefsByOrder.get(orderId).add(refId);
}

async function getBeamConfig(forceRefresh = false) {
  if (!forceRefresh && cachedBeamConfig && Date.now() - cachedBeamConfigAt < 60000) {
    return cachedBeamConfig;
  }
  let gw = {};
  try {
    const res = await query("SELECT value FROM settings WHERE key = 'app_config'");
    if (res.rows.length > 0 && res.rows[0].value && res.rows[0].value.paymentGateway) {
      gw = res.rows[0].value.paymentGateway;
    }
  } catch (e) {
    // Fallback to env if DB not reachable
  }
  const merchantId = (gw.beamMerchantId || process.env.BEAM_MERCHANT_ID || 'nonamelaundry-7rhj4f').trim();
  const apiKey = (gw.beamApiKey || process.env.BEAM_API_KEY || 'qaAUDi/A0K5T3aroVHjyPxPZVIEYL0jmA9Q/0xwB5W4=').trim();
  const environment = (gw.beamEnvironment || process.env.BEAM_ENVIRONMENT || 'production').toLowerCase();
  const isSandbox = environment === 'sandbox' || environment === 'playground' || environment === 'test';
  const baseUrl = isSandbox
    ? 'https://playground.api.beamcheckout.com'
    : 'https://api.beamcheckout.com';

  cachedBeamConfig = {
    merchantId,
    apiKey,
    environment: isSandbox ? 'sandbox' : 'production',
    baseUrl,
    promptpayEnabled: gw.promptpayEnabled !== false,
    creditCardEnabled: gw.creditCardEnabled !== false,
    merchantName: gw.merchantName || 'NoName Laundry Bangkok Co., Ltd.'
  };
  cachedBeamConfigAt = Date.now();
  return cachedBeamConfig;
}

const inFlightMarkPaidPromises = new Map();

function parseOrderBeamRefs(paymentRef) {
  if (!paymentRef || typeof paymentRef !== 'string') return [];
  return paymentRef
    .split(',')
    .map(s => s.trim())
    .filter(s => s && !s.startsWith('TXN-') && !s.startsWith('BEAM-'));
}

async function appendOrderBeamRef(order, newRef) {
  if (!order || !order.id || !newRef) return;
  registerBeamRef(order.id, newRef);
  const existing = parseOrderBeamRefs(order.paymentRef || order.payment_ref || '');
  const merged = Array.from(new Set([...existing, newRef])).slice(-5).join(',');
  const idx = localOrders.findIndex(o => o.id === order.id);
  if (idx !== -1) {
    localOrders[idx].paymentRef = merged;
    saveLocalOrders(localOrders);
  }
  await query('UPDATE orders SET payment_ref = $1, updated_at = NOW() WHERE id = $2 AND COALESCE(payment_status, \'UNPAID\') != \'PAID\'', [merged, order.id]).catch(() => {});
}

async function markOrderPaidFromBeam(orderId, paymentMethod, paymentRef, notePrefix = 'Beam Checkout') {
  if (!orderId) return null;
  if (inFlightMarkPaidPromises.has(orderId)) {
    return inFlightMarkPaidPromises.get(orderId);
  }

  const workPromise = (async () => {
    let currentOrder = null;
    let fromDb = false;
    try {
      const checkRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (checkRes.rows.length > 0) {
        currentOrder = checkRes.rows[0];
        fromDb = true;
      }
    } catch (e) {
      // fallback
    }
    if (!currentOrder) {
      const found = localOrders.find(o => o.id === orderId);
      if (found) currentOrder = found;
    }
    if (!currentOrder) return null;

    const currentStatus = currentOrder.payment_status || currentOrder.paymentStatus;
    if (currentStatus === 'PAID') {
      const alreadyMapped = fromDb ? mapOrder(currentOrder) : currentOrder;
      const locIdx = localOrders.findIndex(o => o.id === orderId);
      if (locIdx !== -1) localOrders[locIdx] = alreadyMapped;
      return alreadyMapped;
    }

    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);
    const ref = paymentRef || ('BEAM-' + Math.floor(100000 + Math.random() * 900000));
    const receiptNumber = `RCP-${orderId}`;
    const currentOrderStatus = currentOrder.status || 'BILLING';
    const nextOrderStatus = currentOrderStatus === 'BILLING' ? 'IN_PROCESS' : currentOrderStatus;

    const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
    for (const k of beamQrCache.keys()) {
      if (k.startsWith(`${orderId}:`)) beamQrCache.delete(k);
    }
    activeBeamRefsByOrder.delete(orderId);
    const newTimelineEvent = {
      status: nextOrderStatus,
      timestamp: timestampStr,
      note: `Cashless payment verified via ${notePrefix} (${paymentMethod}). Ref: ${ref}. Official Receipt #${receiptNumber} issued for ฿${currentOrder.total_price || currentOrder.totalPrice} THB.`
    };
    const updatedTimeline = [...currentTimeline, newTimelineEvent];

    if (fromDb) {
      try {
        const result = await query(`
          UPDATE orders
          SET status = $1,
              payment_status = 'PAID',
              payment_method = $2,
              payment_ref = $3,
              timeline = $4,
              updated_at = NOW()
          WHERE id = $5 AND COALESCE(payment_status, 'UNPAID') != 'PAID'
          RETURNING *
        `, [nextOrderStatus, paymentMethod, ref, JSON.stringify(updatedTimeline), orderId]);

        if (result.rows.length === 0) {
          const reread = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
          if (reread.rows.length > 0) {
            const mappedExisting = mapOrder(reread.rows[0]);
            mappedExisting.receiptNumber = receiptNumber;
            const locIdx = localOrders.findIndex(o => o.id === orderId);
            if (locIdx !== -1) localOrders[locIdx] = mappedExisting;
            return mappedExisting;
          }
        }

        const mapped = mapOrder(result.rows[0]);
        mapped.receiptNumber = receiptNumber;
        const locIdx = localOrders.findIndex(o => o.id === orderId);
        if (locIdx !== -1) localOrders[locIdx] = mapped;
        else localOrders.unshift(mapped);
        saveLocalOrders(localOrders);

        // Automatically dispatch Official Receipt email to customer
        sendOfficialReceiptEmail(mapped).catch(err =>
          console.warn('[BEAM MAILER] Non-blocking receipt email warning:', err.message)
        );

        syncOrderToTlsCloud(mapped).catch(() => {});

        return mapped;
      } catch (e) {
        console.warn('[BEAM] DB update fallback:', e.message);
      }
    }

    const updatedLocal = {
      ...currentOrder,
      status: nextOrderStatus,
      paymentStatus: 'PAID',
      paymentMethod,
      paymentRef: ref,
      receiptNumber,
      timeline: updatedTimeline,
      updatedAt: now.toISOString()
    };
    const locIdx = localOrders.findIndex(o => o.id === orderId);
    if (locIdx !== -1) localOrders[locIdx] = updatedLocal;
    else localOrders.unshift(updatedLocal);
    saveLocalOrders(localOrders);

    sendOfficialReceiptEmail(updatedLocal).catch(err =>
      console.warn('[BEAM MAILER] Non-blocking receipt email warning:', err.message)
    );

    syncOrderToTlsCloud(updatedLocal).catch(() => {});

    return updatedLocal;
  })();

  inFlightMarkPaidPromises.set(orderId, workPromise);
  try {
    return await workPromise;
  } finally {
    inFlightMarkPaidPromises.delete(orderId);
  }
}

// In-memory cache of active Beam PromptPay QR charges by `${orderId}:${netAmountSatang}`
const beamQrCache = new Map();

// Helper: Check a single Beam reference (either `ch_...` chargeId or paymentLinkId)
async function checkBeamRefStatus(beam, refId) {
  if (!beam.merchantId || !beam.apiKey || !refId || refId.startsWith('TXN-') || refId.startsWith('BEAM-')) {
    return { isPaid: false, status: 'PENDING', methodLabel: 'Beam Checkout' };
  }
  const basicAuth = Buffer.from(`${beam.merchantId}:${beam.apiKey}`).toString('base64');
  const isCharge = refId.startsWith('ch_');
  const endpoint = isCharge
    ? `${beam.baseUrl}/api/v1/charges/${encodeURIComponent(refId)}`
    : `${beam.baseUrl}/api/v1/payment-links/${encodeURIComponent(refId)}`;

  const beamRes = await fetch(endpoint, {
    method: 'GET',
    headers: {
      'Authorization': `Basic ${basicAuth}`,
      'Content-Type': 'application/json'
    }
  });
  if (!beamRes.ok) {
    return { isPaid: false, status: 'UNKNOWN', methodLabel: 'Beam Checkout' };
  }
  const data = await beamRes.json().catch(() => ({}));
  const status = String(data.status || '').toUpperCase();
  const isPaid = status === 'PAID' || status === 'COMPLETED' || status === 'SUCCEEDED';
  const pmType = String(data.paymentMethod?.paymentMethodType || '').toUpperCase();
  const methodLabel = pmType === 'CARD'
    ? 'Beam Checkout (Credit / Debit Card)'
    : (pmType === 'QR_PROMPT_PAY' || isCharge)
      ? 'Beam Checkout (Thai PromptPay QR)'
      : 'Beam Checkout (PromptPay / Card)';
  let referenceId = data.referenceId || data.order?.referenceId || '';
  if (!referenceId && isCharge && data.sourceId) {
    try {
      const linkRes = await fetch(`${beam.baseUrl}/api/v1/payment-links/${encodeURIComponent(data.sourceId)}`, {
        method: 'GET',
        headers: {
          'Authorization': `Basic ${basicAuth}`,
          'Content-Type': 'application/json'
        }
      });
      if (linkRes.ok) {
        const linkData = await linkRes.json().catch(() => ({}));
        referenceId = linkData.order?.referenceId || linkData.referenceId || '';
      }
    } catch (e) {}
  }
  return { isPaid, status, methodLabel, referenceId, sourceId: data.sourceId || '', data };
}

// Background Poller: Automatically check Beam Checkout payment status in parallel every 3s
let isBeamAutoPolling = false;
async function pollActiveBeamPaymentLinks() {
  if (isBeamAutoPolling) return;
  isBeamAutoPolling = true;
  try {
    const beam = await getBeamConfig();
    if (!beam.merchantId || !beam.apiKey) return;

    const orderMap = new Map();
    for (const o of localOrders) {
      if (o && o.paymentStatus !== 'PAID' && (o.paymentRef || activeBeamRefsByOrder.has(o.id))) {
        orderMap.set(o.id, o);
      }
    }
    try {
      const dbPending = await query(`
        SELECT * FROM orders
        WHERE COALESCE(payment_status, 'UNPAID') != 'PAID'
          AND payment_ref IS NOT NULL
          AND payment_ref != ''
          AND payment_ref NOT LIKE 'TXN-%'
          AND payment_ref NOT LIKE 'BEAM-%'
        ORDER BY updated_at DESC
        LIMIT 15
      `);
      for (const row of dbPending.rows) {
        const mapped = mapOrder(row);
        orderMap.set(mapped.id, mapped);
      }
    } catch (e) {}

    const pendingOrders = Array.from(orderMap.values()).slice(0, 15);
    if (pendingOrders.length === 0) return;

    await Promise.all(
      pendingOrders.map(async (order) => {
        const refs = new Set(parseOrderBeamRefs(order.paymentRef));
        const tracked = activeBeamRefsByOrder.get(order.id);
        if (tracked) {
          for (const r of tracked) refs.add(r);
        }
        for (const refId of refs) {
          try {
            const check = await checkBeamRefStatus(beam, refId);
            if (check.isPaid) {
              console.log(`[BEAM AUTO-POLL] Detected ${check.status} status for Order ${order.id} (Ref ${refId}) — updating status & issuing Official Receipt RCP-${order.id}`);
              activeBeamRefsByOrder.delete(order.id);
              await markOrderPaidFromBeam(order.id, check.methodLabel, refId);
              break;
            }
          } catch (innerErr) {}
        }
      })
    );
  } catch (err) {
    // silent background poll
  } finally {
    isBeamAutoPolling = false;
  }
}

setInterval(pollActiveBeamPaymentLinks, 3000);

const BILLING_UNLOCKED_STATUSES = new Set([
  'BILLING',
  'IN_PROCESS',
  'WASHING_DRYING',
  'IRONING_FOLDING',
  'QUALITY_CHECK',
  'READY_FOR_DELIVERY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED'
]);

function isOrderBillingUnlocked(order) {
  if (!order) return false;
  return Boolean(order.billingSentAt || BILLING_UNLOCKED_STATUSES.has(String(order.status || '').toUpperCase()));
}

// 1A. Create Live Scannable Thai PromptPay QR Code via Beam Checkout Charges API
app.post('/api/payments/beam/create-qr', async (req, res) => {
  try {
    const { orderId, originUrl, forceNew } = req.body || {};
    if (!orderId) {
      return res.status(400).json({ error: 'orderId is required' });
    }

    let order = null;
    try {
      const dbRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (dbRes.rows.length > 0) order = mapOrder(dbRes.rows[0]);
    } catch (e) {}
    if (!order) {
      order = localOrders.find(o => o.id === orderId);
    }
    if (!order) {
      return res.status(404).json({ error: `Order ${orderId} not found` });
    }

    if (order.paymentStatus === 'PAID') {
      return res.status(400).json({ error: 'Order is already PAID. QR code has been cleared.', paid: true });
    }
    if (!isOrderBillingUnlocked(order)) {
      return res.status(403).json({
        error: 'Payment is locked until the laundry has been weighed and moved to Billing.'
      });
    }

    const totalThb = Number(order.totalPrice || 0);
    if (totalThb <= 0) {
      return res.status(400).json({ error: 'Invalid order total amount for payment.' });
    }

    const beam = await getBeamConfig();
    if (!beam.merchantId || !beam.apiKey) {
      return res.status(400).json({
        error: 'Beam Checkout Merchant ID and API Key are not configured.',
        notConfigured: true
      });
    }

    const netAmountSatang = Math.round(totalThb * 100);
    const cacheKey = `${order.id}:${netAmountSatang}`;
    if (!forceNew && beamQrCache.has(cacheKey)) {
      const cached = beamQrCache.get(cacheKey);
      if (cached && cached.expiresAtMs > Date.now() + 60000) {
        return res.json(cached.payload);
      }
    }

    const baseRedirect = (originUrl || process.env.PUBLIC_SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
    const returnUrl = `${baseRedirect}/?track=${encodeURIComponent(order.id)}&beam_status=success`;

    const chargeBody = {
      amount: netAmountSatang,
      currency: 'THB',
      referenceId: String(order.id),
      paymentMethod: {
        paymentMethodType: 'QR_PROMPT_PAY',
        qrPromptPay: {}
      },
      returnUrl
    };

    const basicAuth = Buffer.from(`${beam.merchantId}:${beam.apiKey}`).toString('base64');
    const beamRes = await fetch(`${beam.baseUrl}/api/v1/charges`, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(chargeBody)
    });

    const data = await beamRes.json().catch(() => ({}));
    if (!beamRes.ok) {
      console.error('[BEAM QR] Error creating PromptPay QR charge:', beamRes.status, data);
      return res.status(beamRes.status).json({
        error: data.message || data.error || `Beam Checkout QR API returned HTTP ${beamRes.status}`,
        details: data
      });
    }

    const chargeId = data.chargeId || data.id || '';
    const base64Png = data.encodedImage?.imageBase64Encoded || '';
    const rawData = data.encodedImage?.rawData || '';
    const expiry = data.encodedImage?.expiry || null;

    if (chargeId) {
      await appendOrderBeamRef(order, chargeId);
    }

    const responsePayload = {
      success: true,
      orderId: order.id,
      chargeId,
      amountThb: totalThb,
      qrImageDataUrl: base64Png ? `data:image/png;base64,${base64Png}` : '',
      rawData,
      expiry,
      environment: beam.environment
    };

    beamQrCache.set(cacheKey, {
      expiresAtMs: expiry ? new Date(expiry).getTime() : (Date.now() + 15 * 60 * 1000),
      payload: responsePayload
    });

    return res.json(responsePayload);
  } catch (err) {
    console.error('[BEAM QR] Exception in create-qr:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 1B. Create Beam Checkout Hosted Payment Link for an Order (Credit / Debit Card & Hosted Checkout)
app.post('/api/payments/beam/create-link', async (req, res) => {
  try {
    const { orderId, originUrl } = req.body;
    if (!orderId) {
      return res.status(400).json({ error: 'orderId is required' });
    }

    let order = null;
    try {
      const dbRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (dbRes.rows.length > 0) order = mapOrder(dbRes.rows[0]);
    } catch (e) {}
    if (!order) {
      order = localOrders.find(o => o.id === orderId);
    }
    if (!order) {
      return res.status(404).json({ error: `Order ${orderId} not found` });
    }

    // Enforce Billing Stage + Admin Unlock before allowing payment link creation
    if (order.paymentStatus === 'PAID') {
      return res.status(400).json({ error: 'Order is already PAID. QR code has been cleared.', paid: true });
    }
    if (!isOrderBillingUnlocked(order)) {
      return res.status(403).json({
        error: 'Payment is locked until the laundry has been weighed and moved to Billing.'
      });
    }

    const totalThb = Number(order.totalPrice || 0);
    if (totalThb <= 0) {
      return res.status(400).json({ error: 'Invalid order total amount for payment.' });
    }

    const beam = await getBeamConfig();
    if (!beam.merchantId || !beam.apiKey) {
      return res.status(400).json({
        error: 'Beam Checkout Merchant ID and API Key are not configured yet. Please configure them in Admin -> Payment Gateway or .env (BEAM_MERCHANT_ID, BEAM_API_KEY).',
        notConfigured: true
      });
    }

    const baseRedirect = (originUrl || process.env.PUBLIC_SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
    const redirectUrl = `${baseRedirect}/?track=${encodeURIComponent(order.id)}&beam_status=success`;

    // Beam Checkout API uses Satang (smallest currency unit: 1 THB = 100 Satang)
    const netAmountSatang = Math.round(totalThb * 100);

    const payload = {
      order: {
        currency: 'THB',
        netAmount: netAmountSatang,
        description: `NoName Laundry Order #${order.id} (${order.serviceName || 'Laundry Service'})`,
        referenceId: String(order.id)
      },
      redirectUrl,
      linkSettings: {
        card: { isEnabled: Boolean(beam.creditCardEnabled) },
        qrPromptPay: { isEnabled: Boolean(beam.promptpayEnabled) }
      }
    };

    const basicAuth = Buffer.from(`${beam.merchantId}:${beam.apiKey}`).toString('base64');
    const beamRes = await fetch(`${beam.baseUrl}/api/v1/payment-links`, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basicAuth}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const data = await beamRes.json().catch(() => ({}));
    if (!beamRes.ok) {
      console.error('[BEAM] Error creating payment link:', beamRes.status, data);
      return res.status(beamRes.status).json({
        error: data.message || data.error || `Beam Checkout API returned HTTP ${beamRes.status}`,
        details: data
      });
    }

    const paymentLinkId = data.paymentLinkId || data.id || '';
    const paymentUrl = data.url || data.paymentUrl || '';

    // Append paymentLinkId reference in order payment_ref for verification
    if (paymentLinkId) {
      await appendOrderBeamRef(order, paymentLinkId);
    }

    return res.json({
      success: true,
      orderId: order.id,
      paymentLinkId,
      url: paymentUrl,
      environment: beam.environment
    });
  } catch (err) {
    console.error('[BEAM] Exception in create-link:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 2. Verify Beam Checkout Payment Status (PostgreSQL-First + Parallel Multi-Ref Check)
app.get('/api/payments/beam/verify/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    let order = null;
    try {
      const dbRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (dbRes.rows.length > 0) {
        order = mapOrder(dbRes.rows[0]);
        const locIdx = localOrders.findIndex(o => o.id === orderId);
        if (locIdx !== -1) localOrders[locIdx] = order;
      }
    } catch (e) {}
    if (!order) {
      order = localOrders.find(o => o.id === orderId) || null;
    }
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.paymentStatus === 'PAID') {
      return res.json({ paid: true, order });
    }

    const beam = await getBeamConfig();
    const candidateRefs = new Set();
    if (req.query.chargeId) candidateRefs.add(String(req.query.chargeId));
    if (req.query.paymentLinkId) candidateRefs.add(String(req.query.paymentLinkId));
    for (const r of parseOrderBeamRefs(order.paymentRef)) {
      candidateRefs.add(r);
    }
    const trackedRefs = activeBeamRefsByOrder.get(order.id);
    if (trackedRefs) {
      for (const r of trackedRefs) candidateRefs.add(r);
    }

    if (beam.merchantId && beam.apiKey && candidateRefs.size > 0) {
      const checks = await Promise.all(
        Array.from(candidateRefs).map(async (refId) => {
          const check = await checkBeamRefStatus(beam, refId);
          return { refId, ...check };
        })
      );

      const paidCheck = checks.find(c => c.isPaid);
      if (paidCheck) {
        activeBeamRefsByOrder.delete(order.id);
        const updated = await markOrderPaidFromBeam(
          order.id,
          paidCheck.methodLabel,
          paidCheck.refId
        );
        return res.json({ paid: true, order: updated, beamStatus: paidCheck.status });
      }

      const firstStatus = checks[0]?.status || 'PENDING';
      return res.json({ paid: false, beamStatus: firstStatus, order });
    }

    return res.json({ paid: order.paymentStatus === 'PAID', order });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Beam Checkout Webhook Endpoint (payment_link.paid / charge.succeeded / charge.failed)
app.get('/api/webhooks/beam', async (req, res) => {
  const beam = await getBeamConfig();
  res.status(200).json({
    status: 'active',
    endpoint: '/api/webhooks/beam',
    merchantId: beam.merchantId,
    environment: beam.environment,
    supportedEvents: ['payment_link.paid', 'charge.succeeded', 'charge.failed']
  });
});

app.post('/api/webhooks/beam', async (req, res) => {
  try {
    const body = req.body || {};
    const eventType = String(
      req.headers['x-beam-event'] ||
      req.headers['beam-event'] ||
      req.headers['x-webhook-event'] ||
      body.event ||
      body.eventType ||
      body.type ||
      ''
    ).toLowerCase();

    const data =
      body.data?.object ||
      body.data?.charge ||
      body.data?.paymentLink ||
      body.data ||
      body.object ||
      body.charge ||
      body.paymentLink ||
      body;

    let status = String(data.status || body.status || '').toUpperCase();
    let referenceId =
      data.order?.referenceId ||
      data.referenceId ||
      data.charge?.referenceId ||
      data.paymentLink?.order?.referenceId ||
      body.order?.referenceId ||
      body.referenceId ||
      '';

    if (!referenceId) {
      const desc = String(data.order?.description || data.description || body.order?.description || body.description || '');
      const descMatch = desc.match(/Order\s+#([A-Za-z0-9_-]+)/i);
      if (descMatch && descMatch[1]) {
        referenceId = descMatch[1];
      }
    }

    const candidateRefIds = Array.from(
      new Set(
        [
          data.chargeId,
          data.paymentLinkId,
          data.sourceId,
          data.id,
          body.chargeId,
          body.paymentLinkId,
          body.sourceId,
          body.id
        ].filter(v => typeof v === 'string' && v.trim().length > 0)
      )
    );
    const primaryRefId = data.chargeId || data.paymentLinkId || data.id || candidateRefIds[0] || '';

    const rawPmType = String(
      data.paymentMethod?.paymentMethodType ||
      (typeof data.paymentMethod === 'string' ? data.paymentMethod : '') ||
      body.paymentMethod?.paymentMethodType ||
      ''
    ).toUpperCase();

    const paymentMethodLabel =
      rawPmType === 'QR_PROMPT_PAY'
        ? 'Beam Checkout (Thai PromptPay QR)'
        : rawPmType === 'CARD'
          ? 'Beam Checkout (Credit / Debit Card)'
          : 'Beam Checkout (PromptPay / Card)';

    console.log(`[BEAM WEBHOOK] Event=${eventType || 'direct'} Status=${status} Ref=${referenceId} Candidates=${candidateRefIds.join(',')}`);

    // If webhook payload only includes chargeId / paymentLinkId / sourceId without referenceId, resolve via DB, memory, or Beam API
    if (!referenceId && candidateRefIds.length > 0) {
      for (const cid of candidateRefIds) {
        if (referenceId) break;
        try {
          const dbMatch = await query(
            'SELECT id FROM orders WHERE payment_ref = $1 OR payment_ref LIKE $2 LIMIT 1',
            [cid, `%${cid}%`]
          );
          if (dbMatch.rows.length > 0) {
            referenceId = dbMatch.rows[0].id;
            break;
          }
        } catch (e) {}

        const localMatch = localOrders.find(o => parseOrderBeamRefs(o.paymentRef).includes(cid));
        if (localMatch) {
          referenceId = localMatch.id;
          break;
        }

        for (const [ordId, refSet] of activeBeamRefsByOrder.entries()) {
          if (refSet && refSet.has(cid)) {
            referenceId = ordId;
            break;
          }
        }
      }

      if (!referenceId) {
        const beam = await getBeamConfig();
        for (const cid of candidateRefIds) {
          const check = await checkBeamRefStatus(beam, cid);
          if (check.referenceId) {
            referenceId = check.referenceId;
          }
          if (check.status && check.status !== 'UNKNOWN' && !status) {
            status = check.status;
          }
          if (referenceId) break;
        }
      }
    }

    const isFailedEvent =
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'EXPIRED' ||
      eventType.includes('failed') ||
      eventType.includes('cancelled') ||
      eventType.includes('expired');

    if (isFailedEvent) {
      console.log(`[BEAM WEBHOOK] Ignored failed/expired payment event (${eventType || status}) for Order=${referenceId || 'unknown'}`);
      return res.status(200).json({
        received: true,
        orderUpdated: false,
        orderId: referenceId || null,
        status: status || 'FAILED'
      });
    }

    const isPaidEvent =
      status === 'PAID' ||
      status === 'SUCCEEDED' ||
      status === 'COMPLETED' ||
      eventType.includes('paid') ||
      eventType.includes('succeeded');

    if (isPaidEvent && referenceId) {
      const updated = await markOrderPaidFromBeam(
        referenceId,
        paymentMethodLabel,
        primaryRefId || `BEAM-${Date.now()}`
      );
      return res.status(200).json({
        received: true,
        orderUpdated: Boolean(updated),
        orderId: referenceId,
        status: updated?.status || 'IN_PROCESS',
        paymentStatus: updated?.paymentStatus || 'PAID',
        receiptNumber: `RCP-${referenceId}`
      });
    }

    return res.status(200).json({ received: true, orderUpdated: false });
  } catch (err) {
    console.error('[BEAM WEBHOOK] Error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Single Order Reconciliation
app.patch('/api/orders/:id/reconcile', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      reconciliationStatus = 'RECONCILED',
      reconciliationNotes = '',
      bankAccountRef = '',
      reconciledBy = 'admin',
      gatewayFee,
      netPayout,
      depositBankRef
    } = req.body;

    const bankRefVal = depositBankRef || bankAccountRef || '';
    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);
    const isReconciled = reconciliationStatus === 'RECONCILED';
    let reconciledAtVal = isReconciled ? now : (reconciliationStatus === 'UNRECONCILED' ? null : now);

    let updatedOrder = null;

    try {
      const existingRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
      if (existingRes.rows && existingRes.rows.length > 0) {
        const currentOrder = existingRes.rows[0];
        const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
        const newTimelineEvent = {
          status: `RECON_${reconciliationStatus}`,
          timestamp: timestampStr,
          note: `Transaction marked as ${reconciliationStatus} by ${reconciledBy}.${bankRefVal ? ` Bank/Batch Ref: ${bankRefVal}.` : ''}${reconciliationNotes ? ` Notes: ${reconciliationNotes}` : ''}`
        };

        const result = await query(`
          UPDATE orders
          SET reconciliation_status = $1,
              reconciled_at = $2,
              reconciled_by = $3,
              reconciliation_notes = $4,
              bank_account_ref = $5,
              gateway_fee = COALESCE($6, gateway_fee),
              net_payout = COALESCE($7, net_payout),
              deposit_bank_ref = COALESCE($8, deposit_bank_ref, bank_account_ref),
              timeline = $9,
              updated_at = NOW()
          WHERE id = $10
          RETURNING *
        `, [
          reconciliationStatus,
          reconciledAtVal,
          reconciledBy,
          reconciliationNotes,
          bankRefVal,
          gatewayFee !== undefined ? Number(gatewayFee) : null,
          netPayout !== undefined ? Number(netPayout) : null,
          bankRefVal,
          JSON.stringify([...currentTimeline, newTimelineEvent]),
          id
        ]);
        if (result.rows && result.rows.length > 0) {
          updatedOrder = mapOrder(result.rows[0]);
        }
      }
    } catch (dbErr) {
      console.warn('[SERVER] PostgreSQL reconcile query failed, falling back to localOrders:', dbErr.message);
    }

    // Always sync localOrders as well
    const locIdx = localOrders.findIndex(o => o.id === id);
    if (locIdx !== -1) {
      const cur = localOrders[locIdx];
      const curTl = Array.isArray(cur.timeline) ? cur.timeline : [];
      const newTimelineEvent = {
        status: `RECON_${reconciliationStatus}`,
        timestamp: timestampStr,
        note: `Transaction marked as ${reconciliationStatus} by ${reconciledBy}.${bankRefVal ? ` Bank/Batch Ref: ${bankRefVal}.` : ''}${reconciliationNotes ? ` Notes: ${reconciliationNotes}` : ''}`
      };
      localOrders[locIdx] = {
        ...cur,
        reconciliationStatus,
        reconciledAt: reconciledAtVal ? reconciledAtVal.toISOString() : null,
        reconciledBy,
        reconciliationNotes,
        bankAccountRef: bankRefVal || cur.bankAccountRef,
        gatewayFee: gatewayFee !== undefined ? Number(gatewayFee) : cur.gatewayFee,
        netPayout: netPayout !== undefined ? Number(netPayout) : cur.netPayout,
        depositBankRef: bankRefVal || cur.depositBankRef,
        timeline: [...curTl, newTimelineEvent],
        updatedAt: now.toISOString()
      };
      saveLocalOrders(localOrders);
      if (!updatedOrder) updatedOrder = localOrders[locIdx];
    }

    if (!updatedOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    res.json(updatedOrder);
  } catch (err) {
    console.error('Error reconciling order:', err);
    res.status(500).json({ error: err.message });
  }
});

// Batch Order Reconciliation
app.post('/api/orders/batch-reconcile', async (req, res) => {
  try {
    const {
      orderIds = [],
      reconciliationStatus = 'RECONCILED',
      bankAccountRef = '',
      notes = '',
      reconciledBy = 'admin'
    } = req.body;

    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ error: 'orderIds array is required' });
    }

    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);
    const isReconciled = reconciliationStatus === 'RECONCILED';
    const reconciledAtVal = isReconciled ? now : null;

    const updatedOrders = [];

    for (const orderId of orderIds) {
      const existingRes = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
      if (existingRes.rows.length === 0) continue;

      const currentOrder = existingRes.rows[0];
      const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
      const newTimelineEvent = {
        status: `RECON_${reconciliationStatus}`,
        timestamp: timestampStr,
        note: `Batch ${reconciliationStatus} by ${reconciledBy}.${bankAccountRef ? ` Batch Ref: ${bankAccountRef}.` : ''}${notes ? ` Notes: ${notes}` : ''}`
      };

      const result = await query(`
        UPDATE orders
        SET reconciliation_status = $1,
            reconciled_at = $2,
            reconciled_by = $3,
            reconciliation_notes = COALESCE($4, reconciliation_notes),
            bank_account_ref = COALESCE($5, bank_account_ref),
            timeline = $6,
            updated_at = NOW()
        WHERE id = $7
        RETURNING *
      `, [
        reconciliationStatus,
        reconciledAtVal,
        reconciledBy,
        notes || currentOrder.reconciliation_notes,
        bankAccountRef || currentOrder.bank_account_ref,
        JSON.stringify([...currentTimeline, newTimelineEvent]),
        orderId
      ]);

      if (result.rows.length > 0) {
        updatedOrders.push(mapOrder(result.rows[0]));
      }
    }

    res.json({ success: true, count: updatedOrders.length, orders: updatedOrders });
  } catch (err) {
    console.error('Error batch reconciling orders:', err);
    res.status(500).json({ error: err.message });
  }
});

// Sales & Reconciliation Summary Report API
app.get('/api/reports/sales-reconciliation', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    let sql = 'SELECT * FROM orders WHERE 1=1';
    const params = [];

    if (startDate) {
      params.push(startDate);
      sql += ` AND created_at >= $${params.length}`;
    }
    if (endDate) {
      params.push(endDate);
      sql += ` AND created_at <= $${params.length}`;
    }

    sql += ' ORDER BY created_at DESC';
    const result = await query(sql, params);
    const orders = result.rows.map(mapOrder);

    let grossRevenue = 0;
    let collectedRevenue = 0;
    let pendingReceivables = 0;
    let reconciledTotal = 0;
    let unreconciledTotal = 0;
    let discrepancyCount = 0;

    const breakdownByMethod = {};
    const breakdownByService = {};

    for (const o of orders) {
      const price = Number(o.totalPrice) || 0;
      grossRevenue += price;

      if (o.paymentStatus === 'PAID') {
        collectedRevenue += price;
        const method = o.paymentMethod || 'PromptPay QR';
        breakdownByMethod[method] = (breakdownByMethod[method] || 0) + price;

        if (o.reconciliationStatus === 'RECONCILED') {
          reconciledTotal += price;
        } else {
          unreconciledTotal += price;
        }
      } else {
        pendingReceivables += price;
      }

      if (o.reconciliationStatus === 'DISCREPANCY') {
        discrepancyCount++;
      }

      const srv = o.serviceName || 'Wash / Fold';
      breakdownByService[srv] = (breakdownByService[srv] || 0) + price;
    }

    res.json({
      summary: {
        totalOrders: orders.length,
        grossRevenue,
        collectedRevenue,
        pendingReceivables,
        reconciledTotal,
        unreconciledTotal,
        reconciledPercent: collectedRevenue > 0 ? Math.round((reconciledTotal / collectedRevenue) * 100) : 0,
        discrepancyCount
      },
      breakdownByMethod,
      breakdownByService,
      orders
    });
  } catch (err) {
    console.error('Error generating sales report:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/orders/:id/invoice/send', async (req, res) => {
  try {
    const { id } = req.params;
    const { channel = 'email', recipient = '', note = '' } = req.body;

    const existingRes = await query('SELECT * FROM orders WHERE id = $1', [id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const currentOrder = existingRes.rows[0];
    const now = new Date();
    const timestampStr = now.toISOString().replace('T', ' ').substring(0, 16);
    const auditNote = note || `Official Tax Invoice (INV-${id}) & Cashless Payment Link dispatched via ${channel.toUpperCase()}${recipient ? ' (' + recipient + ')' : ''}. Total: ฿${currentOrder.total_price} THB.`;

    const currentTimeline = Array.isArray(currentOrder.timeline) ? currentOrder.timeline : [];
    const newTimelineEvent = {
      status: currentOrder.status,
      timestamp: timestampStr,
      note: auditNote
    };

    const result = await query(`
      UPDATE orders
      SET timeline = $1,
          updated_at = NOW()
      WHERE id = $2
      RETURNING *
    `, [JSON.stringify([...currentTimeline, newTimelineEvent]), id]);

    res.json({
      success: true,
      message: `Invoice dispatched via ${channel.toUpperCase()}`,
      order: mapOrder(result.rows[0])
    });
  } catch (err) {
    console.error('Error logging invoice dispatch:', err);
    res.status(500).json({ error: err.message });
  }
});

// 5. Incidents API
app.get('/api/incidents', async (req, res) => {
  try {
    const result = await query('SELECT * FROM incidents ORDER BY created_at DESC');
    res.json(result.rows.map(mapIncident));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/incidents', async (req, res) => {
  try {
    const inc = req.body;
    const id = inc.id || ('INC-' + Math.floor(100 + Math.random() * 900));
    const result = await query(`
      INSERT INTO incidents (id, order_id, customer_name, channel, contact, subject, message, category, severity, affected_item, image_url, status, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', NOW())
      RETURNING *
    `, [
      id,
      inc.orderId || null,
      inc.customerName || '',
      inc.channel || 'online',
      inc.contact || '',
      inc.subject || '',
      inc.message || '',
      inc.category || 'General Inquiry',
      inc.severity || 'normal',
      inc.affectedItem || '',
      inc.imageUrl || null
    ]);
    res.status(201).json(mapIncident(result.rows[0]));
  } catch (err) {
    console.error('Error creating incident:', err);
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/incidents/:id/resolve', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { responseText } = req.body;
    const result = await query(`
      UPDATE incidents
      SET status = 'resolved',
          response = $1,
          updated_at = NOW()
      WHERE id = $2
      RETURNING *
    `, [responseText, id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Incident not found' });
    }
    res.json(mapIncident(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/incidents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await query('DELETE FROM incidents WHERE id = $1', [id]);
    res.json({ success: true, deletedId: id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Settings API
app.get('/api/settings', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const result = await query("SELECT value FROM settings WHERE key = 'app_config'");
    if (result.rows.length === 0) {
      return res.json({});
    }
    res.json(result.rows[0].value);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/settings', requireAdminAuth, async (req, res) => {
  try {
    const updatedSettings = req.body || {};

    // 1. Fetch current settings from DB to perform a safe deep merge
    const currentRes = await query("SELECT value FROM settings WHERE key = 'app_config'");
    const currentSettings = (currentRes.rows.length > 0 && currentRes.rows[0].value) ? currentRes.rows[0].value : {};

    const mergedSettings = {
      ...currentSettings,
      ...updatedSettings,
      paymentGateway: {
        ...(currentSettings.paymentGateway || {}),
        ...(updatedSettings.paymentGateway || {})
      },
      deliveryConfig: {
        ...(currentSettings.deliveryConfig || {}),
        ...(updatedSettings.deliveryConfig || {})
      },
      // Preserve existing postalCodeRates if incoming is omitted or empty
      postalCodeRates: (Array.isArray(updatedSettings.postalCodeRates) && updatedSettings.postalCodeRates.length > 0)
        ? updatedSettings.postalCodeRates
        : (currentSettings.postalCodeRates || defaultDeliveryZones || []),
      // Preserve existing categories if incoming is omitted or empty
      categories: (Array.isArray(updatedSettings.categories) && updatedSettings.categories.length > 0)
        ? updatedSettings.categories
        : (currentSettings.categories || [])
    };

    await query(`
      INSERT INTO settings (key, value, updated_at)
      VALUES ('app_config', $1, NOW())
      ON CONFLICT (key)
      DO UPDATE SET value = $1, updated_at = NOW()
    `, [JSON.stringify(mergedSettings)]);
    cachedBeamConfig = null;
    cachedBeamConfigAt = 0;
    console.log('[POSTGRES] Settings merged & updated successfully:', Object.keys(updatedSettings));
    res.json({ success: true, settings: mergedSettings });
  } catch (err) {
    console.error('[POSTGRES ERROR] Updating settings:', err);
    res.status(500).json({ error: err.message });
  }
});

// Dedicated Delivery Zones CRUD Endpoints for granular, atomic updates
app.put('/api/delivery-zones/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;
    const currentRes = await query("SELECT value FROM settings WHERE key = 'app_config'");
    const currentSettings = (currentRes.rows.length > 0 && currentRes.rows[0].value) ? currentRes.rows[0].value : {};
    let rates = currentSettings.postalCodeRates || defaultDeliveryZones || [];

    const cleanId = String(id || '').trim();
    let idx = rates.findIndex(r => r.id && r.id === cleanId);
    if (idx === -1) {
      idx = rates.findIndex(r => r.code === cleanId);
    }
    if (idx === -1) {
      return res.status(404).json({ error: `Delivery zone "${id}" not found.` });
    }

    rates[idx] = {
      ...rates[idx],
      ...updates,
      fee: updates.fee !== undefined ? Math.max(0, Number(updates.fee)) : rates[idx].fee,
      freeDeliveryAbove: updates.freeDeliveryAbove !== undefined ? Number(updates.freeDeliveryAbove) : rates[idx].freeDeliveryAbove,
      isActive: updates.isActive !== undefined ? Boolean(updates.isActive) : rates[idx].isActive
    };

    currentSettings.postalCodeRates = rates;
    await query(`
      UPDATE settings
      SET value = $1, updated_at = NOW()
      WHERE key = 'app_config'
    `, [JSON.stringify(currentSettings)]);

    console.log(`[POSTGRES] Delivery zone "${cleanId}" updated to fee ฿${rates[idx].fee}`);
    res.json({ success: true, zone: rates[idx], postalCodeRates: rates });
  } catch (err) {
    console.error('[POSTGRES ERROR] Updating delivery zone:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/delivery-zones', requireAdminAuth, async (req, res) => {
  try {
    const newZone = req.body;
    if (!newZone || !newZone.code) {
      return res.status(400).json({ error: 'Zone postal code is required.' });
    }
    const currentRes = await query("SELECT value FROM settings WHERE key = 'app_config'");
    const currentSettings = (currentRes.rows.length > 0 && currentRes.rows[0].value) ? currentRes.rows[0].value : {};
    let rates = currentSettings.postalCodeRates || defaultDeliveryZones || [];

    const existingIdx = rates.findIndex(r => (newZone.id && r.id === newZone.id) || (r.code === newZone.code && r.subdistrict === newZone.subdistrict));
    if (existingIdx !== -1) {
      rates[existingIdx] = { ...rates[existingIdx], ...newZone };
    } else {
      rates.push(newZone);
    }

    currentSettings.postalCodeRates = rates;
    await query(`
      UPDATE settings
      SET value = $1, updated_at = NOW()
      WHERE key = 'app_config'
    `, [JSON.stringify(currentSettings)]);

    res.json({ success: true, zone: newZone, postalCodeRates: rates });
  } catch (err) {
    console.error('[POSTGRES ERROR] Adding delivery zone:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/delivery-zones/:id', requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const cleanId = String(id || '').trim();
    const currentRes = await query("SELECT value FROM settings WHERE key = 'app_config'");
    const currentSettings = (currentRes.rows.length > 0 && currentRes.rows[0].value) ? currentRes.rows[0].value : {};
    let rates = currentSettings.postalCodeRates || [];

    rates = rates.filter(r => r.id !== cleanId && r.code !== cleanId);
    currentSettings.postalCodeRates = rates;

    await query(`
      UPDATE settings
      SET value = $1, updated_at = NOW()
      WHERE key = 'app_config'
    `, [JSON.stringify(currentSettings)]);

    res.json({ success: true, id: cleanId });
  } catch (err) {
    console.error('[POSTGRES ERROR] Deleting delivery zone:', err);
    res.status(500).json({ error: err.message });
  }
});

// 7. Customers API
app.get('/api/customers', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    await pullTlsCustomersToNoname(query, mapCustomer, (u) => { localCustomers = u; saveLocalCustomers(u); }).catch(() => {});
    const result = await query('SELECT * FROM customers ORDER BY created_at DESC').catch(() => ({ rows: [] }));
    const dbCustomers = (result?.rows || []).map(mapCustomer).filter(Boolean);
    const combined = mergeCustomerLists(dbCustomers, localCustomers);
    res.json(combined);
  } catch (err) {
    console.warn('[SERVER] PostgreSQL query fallback for /api/customers:', err.message);
    res.json(localCustomers);
  }
});

// SMTP Mail Server Diagnostics & Status
app.get('/api/admin/smtp-status', async (req, res) => {
  try {
    const status = await verifySmtpConnection();
    res.json(status);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/admin/test-email', async (req, res) => {
  try {
    const { testRecipient } = req.body || {};
    const recipient = (testRecipient || process.env.NOTIFICATION_EMAIL || 'nonamelaundrybooking@gmail.com').trim();
    const testOrder = {
      id: 'NNL-TEST-SMTP',
      customerName: 'Admin Diagnostics',
      email: recipient,
      serviceName: 'Wash / Fold (SMTP Diagnostic Test)',
      actualWeightKg: 5.0,
      minWeightAppliedKg: 5.0,
      pricePerKg: 70,
      totalPrice: 350,
      pickupDate: new Date().toISOString().split('T')[0],
      pickupTime: '10:00 - 12:00',
      deliveryDate: 'Standard',
      deliveryTime: '18:00',
      condoName: 'HQ Central Facility',
      roomNumber: 'Diagnostic Suite',
      district: 'Watthana',
      subdistrict: 'Khlong Tan Nuea',
      city: 'Bangkok',
      unit: 'KG',
      items: [{ serviceName: 'Wash / Fold (SMTP Diagnostic Test)', quantity: 5.0, unit: 'KG', pricePerKg: 70, billableAmount: 5.0 }]
    };
    const emailRes = await sendConfirmedBillingEmail(testOrder, recipient);
    res.json(emailRes);
  } catch (err) {
    res.status(500).json({ sent: false, error: err.message });
  }
});

// Customer Authentication (Login via TLS Cloud Backend or Local DB Fallback)
app.post('/api/customers/login', async (req, res) => {
  try {
    const { identifier, pinCode, password } = req.body;
    const authSecret = (password || pinCode || '').trim();

    if (!identifier || !authSecret) {
      return res.status(400).json({ error: 'กรุณากรอกเบอร์มือถือ (หรือ Customer ID) และรหัสผ่าน/PIN' });
    }

    const cleanInput = identifier.trim();

    // 1. Prioritize TLS Cloud Backend (Test Server or Production Server via TLS_API_URL)
    try {
      const tlsLoginRes = await callTlsApi('/api/v1/external/auth/login', {
        method: 'POST',
        body: {
          identifier: cleanInput,
          phone: cleanInput,
          email: cleanInput,
          password: authSecret,
          brand: TLS_BRAND
        }
      });

      if (tlsLoginRes.ok && tlsLoginRes.data?.success && tlsLoginRes.data?.customer) {
        console.log(`[AUTH] Successfully logged in via TLS Cloud (${TLS_API_URL}):`, tlsLoginRes.data.customer.name);
        const tlsCust = tlsLoginRes.data.customer;
        const token = tlsLoginRes.data.token;

        // Fetch customer's orders from TLS Cloud
        let orders = [];
        try {
          const tlsOrdersRes = await callTlsApi('/api/v1/external/orders', {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${token}` }
          });
          if (tlsOrdersRes.ok && Array.isArray(tlsOrdersRes.data)) {
            orders = tlsOrdersRes.data;
          }
        } catch (oErr) {
          console.warn('[AUTH] Error fetching TLS orders:', oErr.message);
        }

        // Normalize TLS Customer to NoName Frontend format
        const normalizedCustomer = {
          id: tlsCust.id,
          fullName: tlsCust.name || tlsCust.fullName || cleanInput,
          name: tlsCust.name,
          nickName: tlsCust.nickName || '',
          gender: tlsCust.gender || 'Rather not say',
          mobileNumber: tlsCust.phone || cleanInput,
          phone: tlsCust.phone || cleanInput,
          email: tlsCust.email || '',
          lineId: tlsCust.lineId || '',
          tier: tlsCust.tier || 'Regular',
          isVIP: Boolean(tlsCust.isVIP),
          creditBalance: tlsCust.creditBalance || 0,
          addresses: Array.isArray(tlsCust.addresses) ? tlsCust.addresses.map(a => ({
            id: a.id,
            label: a.label || a.placeName || 'Home',
            placeName: a.placeName || '',
            address: a.address || '',
            district: a.district || '',
            roomNumber: a.roomNumber || '',
            latitude: a.latitude,
            longitude: a.longitude,
            googleMapsUrl: a.googleMapsUrl || (a.latitude && a.longitude ? `https://maps.google.com/?q=${a.latitude},${a.longitude}` : ''),
            leaveWithJuristic: a.leaveWithJuristic !== false,
            isPrimary: Boolean(a.isPrimary)
          })) : []
        };

        // Cache/upsert into local customers table for offline/POS availability
        try {
          await query(`
            INSERT INTO customers (
              id, full_name, nick_name, gender, mobile_number, email, tier, addresses, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
            ON CONFLICT (id) DO UPDATE SET
              full_name = EXCLUDED.full_name,
              nick_name = EXCLUDED.nick_name,
              mobile_number = EXCLUDED.mobile_number,
              email = EXCLUDED.email,
              tier = EXCLUDED.tier,
              addresses = EXCLUDED.addresses,
              updated_at = NOW()
          `, [
            normalizedCustomer.id,
            normalizedCustomer.fullName,
            normalizedCustomer.nickName,
            normalizedCustomer.gender,
            normalizedCustomer.mobileNumber,
            normalizedCustomer.email,
            normalizedCustomer.tier,
            JSON.stringify(normalizedCustomer.addresses)
          ]);
        } catch (syncErr) {
          console.warn('[AUTH] Local DB customer sync notice:', syncErr.message);
        }

        return res.json({
          success: true,
          source: 'tls_cloud',
          token,
          customer: normalizedCustomer,
          orders
        });
      }
    } catch (tlsErr) {
      console.warn('[AUTH] TLS Cloud login attempt failed, trying local DB fallback:', tlsErr.message);
    }

    // 2. Fallback to Local PostgreSQL database or localCustomers check
    const digitsOnly = cleanInput.replace(/\D/g, '');
    const last8Digits = digitsOnly.length >= 8 ? digitsOnly.slice(-8) : digitsOnly;

    let customer = null;
    try {
      const custRes = await query(`
        SELECT * FROM customers 
        WHERE LOWER(id) = LOWER($1)
           OR LOWER(email) = LOWER($1)
           OR LOWER(mobile_number) = LOWER($1)
           OR ($2 <> '' AND regexp_replace(mobile_number, '[^0-9]', '', 'g') LIKE '%' || $2)
           OR ($2 <> '' AND regexp_replace(secondary_mobile, '[^0-9]', '', 'g') LIKE '%' || $2)
        LIMIT 1
      `, [cleanInput, last8Digits]);

      if (custRes.rows.length > 0) {
        customer = mapCustomer(custRes.rows[0]);
      }
    } catch (pgErr) {
      console.warn('[AUTH] Customer login PG lookup fallback:', pgErr.message);
    }

    if (!customer) {
      const localMatch = (localCustomers || []).find(c => {
        if (!c) return false;
        if (c.id && c.id.toLowerCase() === cleanInput.toLowerCase()) return true;
        if (c.email && c.email.toLowerCase() === cleanInput.toLowerCase()) return true;
        if (c.mobileNumber && c.mobileNumber.toLowerCase() === cleanInput.toLowerCase()) return true;
        const c1 = (c.mobileNumber || '').replace(/\D/g, '');
        const c2 = (c.secondaryMobile || '').replace(/\D/g, '');
        return last8Digits && ((c1.length >= 8 && c1.endsWith(last8Digits)) || (c2.length >= 8 && c2.endsWith(last8Digits)));
      });
      if (localMatch) {
        customer = localMatch;
      }
    }

    if (!customer) {
      return res.status(401).json({ error: 'Customer account not found. Please check your mobile number or register a new account.' });
    }

    const customerPin = (customer.pinCode || '123456').trim();
    if (customerPin !== authSecret) {
      return res.status(401).json({ error: 'Incorrect 6-digit PIN or password. Please try again.' });
    }

    // Fetch this customer's laundry orders from local DB + localOrders fallback
    const custPhoneDigits = (customer.mobileNumber || '').replace(/\D/g, '');
    const custPhoneSuffix = custPhoneDigits.length >= 8 ? custPhoneDigits.slice(-8) : '';
    let dbOrders = [];
    try {
      const ordersRes = await query(`
        SELECT * FROM orders 
        WHERE customer_id = $1 
           OR LOWER(customer_name) = LOWER($2)
           OR contact_value = $3
           OR ($4 <> '' AND LOWER(email) = LOWER($4))
           OR ($5 <> '' AND regexp_replace(contact_value, '[^0-9]', '', 'g') LIKE '%' || $5)
        ORDER BY created_at DESC
      `, [customer.id, customer.fullName || '', customer.mobileNumber || '', customer.email || '', custPhoneSuffix]);
      dbOrders = ordersRes.rows.map(mapOrder);
    } catch (ordErr) {
      console.warn('[AUTH] Customer orders PG lookup fallback:', ordErr.message);
    }

    const orderMap = new Map();
    for (const o of dbOrders) {
      if (o && o.id) orderMap.set(o.id, o);
    }
    for (const lo of (localOrders || [])) {
      if (!lo || !lo.id || orderMap.has(lo.id)) continue;
      const matchId = lo.customerId === customer.id;
      const matchName = lo.customerName && customer.fullName && lo.customerName.trim().toLowerCase() === customer.fullName.trim().toLowerCase();
      const matchEmail = lo.email && customer.email && lo.email.trim().toLowerCase() === customer.email.trim().toLowerCase();
      const loDigits = (lo.contactValue || lo.mobileNumber || '').replace(/\D/g, '');
      const matchPhone = custPhoneSuffix && loDigits.length >= 8 && loDigits.endsWith(custPhoneSuffix);
      if (matchId || matchName || matchEmail || matchPhone) {
        orderMap.set(lo.id, lo);
      }
    }

    const orders = Array.from(orderMap.values()).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const token = 'cust_session_' + Buffer.from(`${customer.id}:${Date.now()}`).toString('base64');

    res.json({
      success: true,
      source: 'local_db',
      token,
      customer,
      orders
    });
  } catch (err) {
    console.error('Customer login error:', err);
    res.status(500).json({ error: 'Internal server error during login' });
  }
});

// Get Customer Orders (from TLS Cloud if token exists, or Local DB + localOrders)
app.get('/api/customers/:id/orders', async (req, res) => {
  try {
    const { id } = req.params;
    const authHeader = req.headers.authorization;

    // If request contains JWT token from TLS, fetch from TLS Cloud API
    if (authHeader && authHeader.startsWith('Bearer eyJ')) {
      const tlsOrdersRes = await callTlsApi('/api/v1/external/orders', {
        method: 'GET',
        headers: { 'Authorization': authHeader }
      });
      if (tlsOrdersRes.ok && Array.isArray(tlsOrdersRes.data)) {
        return res.json(tlsOrdersRes.data);
      }
    }

    let customer = null;
    try {
      const custRes = await query('SELECT * FROM customers WHERE id = $1', [id]);
      if (custRes.rows.length > 0) {
        customer = mapCustomer(custRes.rows[0]);
      }
    } catch (pgErr) {}

    if (!customer) {
      customer = (localCustomers || []).find(c => c && c.id === id) || null;
    }

    if (!customer) {
      return res.json([]);
    }

    const custPhoneDigits = (customer.mobileNumber || '').replace(/\D/g, '');
    const custPhoneSuffix = custPhoneDigits.length >= 8 ? custPhoneDigits.slice(-8) : '';
    let dbOrders = [];

    try {
      const ordersRes = await query(`
        SELECT * FROM orders 
        WHERE customer_id = $1 
           OR LOWER(customer_name) = LOWER($2)
           OR contact_value = $3
           OR ($4 <> '' AND LOWER(email) = LOWER($4))
           OR ($5 <> '' AND regexp_replace(contact_value, '[^0-9]', '', 'g') LIKE '%' || $5)
        ORDER BY created_at DESC
      `, [customer.id, customer.fullName || '', customer.mobileNumber || '', customer.email || '', custPhoneSuffix]);
      dbOrders = ordersRes.rows.map(mapOrder);
    } catch (ordErr) {}

    const orderMap = new Map();
    for (const o of dbOrders) {
      if (o && o.id) orderMap.set(o.id, o);
    }
    for (const lo of (localOrders || [])) {
      if (!lo || !lo.id || orderMap.has(lo.id)) continue;
      const matchId = lo.customerId === customer.id;
      const matchName = lo.customerName && customer.fullName && lo.customerName.trim().toLowerCase() === customer.fullName.trim().toLowerCase();
      const matchEmail = lo.email && customer.email && lo.email.trim().toLowerCase() === customer.email.trim().toLowerCase();
      const loDigits = (lo.contactValue || lo.mobileNumber || '').replace(/\D/g, '');
      const matchPhone = custPhoneSuffix && loDigits.length >= 8 && loDigits.endsWith(custPhoneSuffix);
      if (matchId || matchName || matchEmail || matchPhone) {
        orderMap.set(lo.id, lo);
      }
    }

    const mergedOrders = Array.from(orderMap.values()).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json(mergedOrders);
  } catch (err) {
    console.error('Error fetching customer orders:', err);
    res.status(500).json({ error: err.message });
  }
});

// Check mobile number availability in real-time (aliases: /check-mobile and /lookup)
app.get(['/api/customers/check-mobile', '/api/customers/lookup'], async (req, res) => {
  try {
    const rawPhone = req.query.phone || req.query.mobile || '';
    const cleanDigits = rawPhone.replace(/\D/g, '');
    if (!cleanDigits || cleanDigits.length < 8) {
      return res.json({ exists: false });
    }
    const suffix = cleanDigits.slice(-9);

    let found = null;
    try {
      const result = await query(`
        SELECT * FROM customers 
        WHERE regexp_replace(mobile_number, '[^0-9]', '', 'g') LIKE $1
           OR regexp_replace(secondary_mobile, '[^0-9]', '', 'g') LIKE $1
        LIMIT 1
      `, [`%${suffix}`]);
      if (result.rows.length > 0) {
        found = mapCustomer(result.rows[0]);
      }
    } catch (pgErr) {
      console.warn('[SERVER] Check mobile PG query fallback:', pgErr.message);
    }

    if (!found) {
      const localCust = (localCustomers || []).find(c => {
        const c1 = (c.mobileNumber || '').replace(/\D/g, '');
        const c2 = (c.secondaryMobile || '').replace(/\D/g, '');
        return (c1.length >= 8 && c1.slice(-9) === suffix) || (c2.length >= 8 && c2.slice(-9) === suffix);
      });
      if (localCust) {
        found = localCust;
      }
    }

    if (found) {
      const fEmail = String(found.email || '').toLowerCase();
      const fName = String(found.fullName || '').toLowerCase();
      const fId = String(found.id || '').toLowerCase();
      if (
        fEmail.includes('@example.com') ||
        fEmail.includes('test_noname') ||
        fName.includes('test noname') ||
        fId === 'a15623b8-35ec-40a9-b178-ccf11706a41a' ||
        suffix.endsWith('899990001')
      ) {
        return res.json({ exists: false });
      }
      return res.json({
        exists: true,
        customer: {
          id: found.id,
          firstName: found.firstName || (found.fullName ? found.fullName.split(' ')[0] : ''),
          lastName: found.lastName || (found.fullName ? found.fullName.split(' ').slice(1).join(' ') : ''),
          fullName: found.fullName,
          email: found.email,
          mobileNumber: found.mobileNumber,
          condoName: found.addresses?.[0]?.label || found.addresses?.[0]?.address || '',
          roomNumber: found.addresses?.[0]?.roomNumber || '',
          district: found.addresses?.[0]?.district || '',
          addresses: found.addresses || []
        }
      });
    }

    return res.json({ exists: false });
  } catch (err) {
    console.error('Error in /api/customers/check-mobile:', err);
    res.status(500).json({ error: err.message });
  }
});

// Public Customer Registration (Syncs to TLS Cloud + Local DB)
app.post('/api/customers/register', async (req, res) => {
  try {
    const data = req.body;
    const fName = (data.firstName || (data.fullName ? data.fullName.trim().split(' ')[0] : '')).trim();
    const lName = (data.lastName || (data.fullName ? data.fullName.trim().split(' ').slice(1).join(' ') : '')).trim();
    const fullNameCombined = (data.fullName || `${fName} ${lName}`).trim();

    if (!fName || !lName) {
      return res.status(400).json({ error: 'First Name and Last Name are required (กรุณากรอกทั้งชื่อและนามสกุล).' });
    }
    if (!data.mobileNumber) {
      return res.status(400).json({ error: 'Mobile number is required.' });
    }
    if (!data.email || !data.email.trim() || !data.email.includes('@')) {
      return res.status(400).json({ error: 'A valid email address is required for sending invoices, booking confirmations, and delivery updates.' });
    }

    const cleanDigits = (data.mobileNumber || '').replace(/\D/g, '');
    if (cleanDigits.length < 8) {
      return res.status(400).json({ error: 'Please enter a valid mobile number (at least 8 digits).' });
    }
    const suffix = cleanDigits.slice(-9);

    // Uniqueness validation: Disallow registering the same mobile number again
    let existingCust = null;
    try {
      const checkRes = await query(`
        SELECT * FROM customers 
        WHERE regexp_replace(mobile_number, '[^0-9]', '', 'g') LIKE $1
           OR regexp_replace(secondary_mobile, '[^0-9]', '', 'g') LIKE $1
        LIMIT 1
      `, [`%${suffix}`]);
      if (checkRes.rows.length > 0) {
        existingCust = mapCustomer(checkRes.rows[0]);
      }
    } catch (pgErr) {}

    if (!existingCust) {
      existingCust = (localCustomers || []).find(c => {
        const c1 = (c.mobileNumber || '').replace(/\D/g, '');
        const c2 = (c.secondaryMobile || '').replace(/\D/g, '');
        return (c1.length >= 8 && c1.slice(-9) === suffix) || (c2.length >= 8 && c2.slice(-9) === suffix);
      });
    }

    if (existingCust) {
      return res.status(409).json({
        error: 'This mobile number is already registered in our system. Each customer may only register one account with a mobile number. Please log in or use a different phone number.'
      });
    }

    let addresses = Array.isArray(data.addresses) ? data.addresses : [];
    if (addresses.length === 0 && (data.condoName || data.address || data.district)) {
      addresses = [{
        id: 'ADDR-' + Math.floor(100 + Math.random() * 900),
        label: (data.condoName || data.addressLabel || 'Home').trim(),
        address: data.address ? data.address.trim() : `${(data.condoName || '').trim()}, ${data.district || 'Bangkok'}`,
        district: data.district || 'Watthana (Thonglor, Ekkamai, Phrom Phong)',
        roomNumber: (data.roomNumber || '').trim(),
        googleMapsUrl: (data.googleMapsUrl || '').trim() || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(((data.condoName || data.address || '') + ' ' + (data.district || 'Bangkok')).trim())}`,
        leaveWithJuristic: data.leaveWithJuristic !== undefined ? Boolean(data.leaveWithJuristic) : true,
        isPrimary: true
      }];
    }

    const primaryAddress = addresses.find(a => a.isPrimary) || addresses[0];

    // 1. Register to TLS Cloud Backend
    let tlsToken = null;
    let registeredCustId = data.id || ('CUST-' + Math.floor(1000 + Math.random() * 9000));
    try {
      const cleanPhone = (data.mobileNumber || '').replace(/[^0-9]/g, '');
      const tlsPayload = {
        name: fullNameCombined,
        phone: cleanPhone,
        password: (data.pinCode || data.password || '123456').trim(),
        email: data.email ? data.email.trim().toLowerCase() : undefined,
        nickName: (data.nickName || fName).trim() || undefined,
        gender: data.gender || 'Rather not say',
        address: primaryAddress ? {
          label: primaryAddress.label || 'Home',
          placeName: primaryAddress.label || undefined,
          latitude: primaryAddress.latitude ? parseFloat(primaryAddress.latitude) : undefined,
          longitude: primaryAddress.longitude ? parseFloat(primaryAddress.longitude) : undefined,
          googleMapsUrl: primaryAddress.googleMapsUrl || undefined,
          address: primaryAddress.address,
          roomNumber: primaryAddress.roomNumber || undefined,
          district: primaryAddress.district || undefined,
          leaveWithJuristic: primaryAddress.leaveWithJuristic !== false,
          isPrimary: true
        } : undefined
      };

      const tlsRegisterRes = await callTlsApi('/api/v1/external/auth/register', {
        method: 'POST',
        body: tlsPayload
      });

      if (tlsRegisterRes.ok && tlsRegisterRes.data?.customer) {
        console.log('[REGISTRATION] Successfully registered on TLS Cloud:', tlsRegisterRes.data.customer.id);
        registeredCustId = tlsRegisterRes.data.customer.id;
        tlsToken = tlsRegisterRes.data.token;
      } else {
        console.warn('[REGISTRATION] TLS Cloud register note:', tlsRegisterRes.data);
      }
    } catch (tlsErr) {
      console.warn('[REGISTRATION] TLS Cloud register attempt failed:', tlsErr.message);
    }

    // 2. Persist to local PostgreSQL DB
    const now = new Date();
    const result = await query(`
      INSERT INTO customers (
        id, first_name, last_name, full_name, nick_name, gender, date_of_birth,
        mobile_number, is_whatsapp, secondary_mobile, is_secondary_whatsapp,
        email, line_id, pin_code, is_verified, verified_via, tier,
        notes, company_tax, addresses, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17,
        $18, $19, $20, $21, $21
      )
      ON CONFLICT (id) DO UPDATE SET
        first_name = EXCLUDED.first_name,
        last_name = EXCLUDED.last_name,
        full_name = EXCLUDED.full_name,
        email = EXCLUDED.email,
        addresses = EXCLUDED.addresses,
        updated_at = NOW()
      RETURNING *
    `, [
      registeredCustId,
      fName,
      lName,
      fullNameCombined,
      (data.nickName || fName).trim(),
      data.gender || 'Rather not say',
      data.dateOfBirth || null,
      data.mobileNumber.trim(),
      data.isWhatsApp !== undefined ? Boolean(data.isWhatsApp) : true,
      (data.secondaryMobile || '').trim(),
      Boolean(data.isSecondaryWhatsApp),
      (data.email || '').trim().toLowerCase(),
      (data.lineId || '').trim(),
      (data.pinCode || data.password || '123456').trim(),
      Boolean(data.isVerified),
      data.verifiedVia || null,
      data.tier || 'New',
      data.notes || '',
      JSON.stringify(data.companyTax || {}),
      JSON.stringify(addresses),
      now
    ]);

    const mapped = mapCustomer(result.rows[0]);
    localCustomers = [mapped, ...(localCustomers || []).filter(c => c.id !== mapped.id)];
    saveLocalCustomers(localCustomers);
    syncCustomerToTlsCloud({ ...mapped, pinCode: (data.pinCode || data.password || '123456').trim() }, query).catch(() => {});

    console.log(`[CUSTOMER REGISTERED] ID: ${mapped.id}, Name: ${mapped.fullName}, Mobile: ${mapped.mobileNumber}`);
    res.status(201).json({
      success: true,
      token: tlsToken || ('cust_session_' + Buffer.from(`${mapped.id}:${Date.now()}`).toString('base64')),
      customer: mapped
    });
  } catch (err) {
    console.error('Error registering customer:', err);
    res.status(500).json({ error: err.message });
  }
});

// Admin / Store Sync Customer
app.post('/api/customers', async (req, res) => {
  try {
    const data = req.body;
    if (!data.fullName) {
      return res.status(400).json({ error: 'Customer full name is required.' });
    }

    const id = data.id || ('CUST-' + Math.floor(1000 + Math.random() * 9000));
    const now = new Date();

    let addresses = Array.isArray(data.addresses) ? data.addresses : [];
    if (addresses.length === 0 && (data.condoName || data.address || data.district)) {
      addresses = [{
        id: 'ADDR-' + Math.floor(100 + Math.random() * 900),
        label: (data.condoName || data.addressLabel || 'Home').trim(),
        address: data.address ? data.address.trim() : `${(data.condoName || '').trim()}, ${data.district || 'Bangkok'}`,
        district: data.district || 'Watthana (Thonglor, Ekkamai, Phrom Phong)',
        roomNumber: (data.roomNumber || '').trim(),
        googleMapsUrl: (data.googleMapsUrl || '').trim() || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(((data.condoName || data.address || '') + ' ' + (data.district || 'Bangkok')).trim())}`,
        leaveWithJuristic: data.leaveWithJuristic !== undefined ? Boolean(data.leaveWithJuristic) : true,
        isPrimary: true
      }];
    }

    const fName = (data.firstName || (data.fullName ? data.fullName.trim().split(' ')[0] : '')).trim();
    const lName = (data.lastName || (data.fullName ? data.fullName.trim().split(' ').slice(1).join(' ') : '')).trim();
    const fullNameCombined = (data.fullName || `${fName} ${lName}`).trim();

    const result = await query(`
      INSERT INTO customers (
        id, first_name, last_name, full_name, nick_name, gender, date_of_birth,
        mobile_number, is_whatsapp, secondary_mobile, is_secondary_whatsapp,
        email, line_id, pin_code, is_verified, verified_via, tier,
        notes, company_tax, addresses, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17,
        $18, $19, $20, $21, $21
      )
      ON CONFLICT (id) DO UPDATE SET
        first_name = EXCLUDED.first_name,
        last_name = EXCLUDED.last_name,
        full_name = EXCLUDED.full_name,
        nick_name = EXCLUDED.nick_name,
        gender = EXCLUDED.gender,
        date_of_birth = EXCLUDED.date_of_birth,
        mobile_number = EXCLUDED.mobile_number,
        is_whatsapp = EXCLUDED.is_whatsapp,
        secondary_mobile = EXCLUDED.secondary_mobile,
        is_secondary_whatsapp = EXCLUDED.is_secondary_whatsapp,
        email = EXCLUDED.email,
        line_id = EXCLUDED.line_id,
        pin_code = EXCLUDED.pin_code,
        is_verified = EXCLUDED.is_verified,
        verified_via = EXCLUDED.verified_via,
        tier = EXCLUDED.tier,
        notes = EXCLUDED.notes,
        company_tax = EXCLUDED.company_tax,
        addresses = EXCLUDED.addresses,
        updated_at = NOW()
      RETURNING *
    `, [
      id,
      fName,
      lName,
      fullNameCombined,
      (data.nickName || fName).trim(),
      data.gender || 'Rather not say',
      data.dateOfBirth || null,
      data.mobileNumber ? data.mobileNumber.trim() : '',
      data.isWhatsApp !== undefined ? Boolean(data.isWhatsApp) : true,
      (data.secondaryMobile || '').trim(),
      Boolean(data.isSecondaryWhatsApp),
      (data.email || '').trim().toLowerCase(),
      (data.lineId || '').trim(),
      (data.pinCode || data.password || '123456').trim(),
      Boolean(data.isVerified),
      data.verifiedVia || null,
      data.tier || 'Regular',
      data.notes || '',
      JSON.stringify(data.companyTax || {}),
      JSON.stringify(addresses),
      now
    ]);

    const mapped = mapCustomer(result.rows[0]);
    localCustomers = [mapped, ...(localCustomers || []).filter(c => c.id !== mapped.id)];
    saveLocalCustomers(localCustomers);
    syncCustomerToTlsCloud(mapped, query).catch(() => {});

    res.status(201).json(mapped);
  } catch (err) {
    console.error('Error saving customer:', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;

    let mapped = null;
    try {
      const result = await query(`
        UPDATE customers SET
          full_name = COALESCE($1, full_name),
          nick_name = COALESCE($2, nick_name),
          gender = COALESCE($3, gender),
          date_of_birth = COALESCE($4, date_of_birth),
          mobile_number = COALESCE($5, mobile_number),
          is_whatsapp = COALESCE($6, is_whatsapp),
          secondary_mobile = COALESCE($7, secondary_mobile),
          is_secondary_whatsapp = COALESCE($8, is_secondary_whatsapp),
          email = COALESCE($9, email),
          line_id = COALESCE($10, line_id),
          pin_code = COALESCE($11, pin_code),
          tier = COALESCE($12, tier),
          notes = COALESCE($13, notes),
          company_tax = COALESCE($14::jsonb, company_tax),
          addresses = COALESCE($15::jsonb, addresses),
          updated_at = NOW()
        WHERE id = $16
        RETURNING *
      `, [
        data.fullName ? data.fullName.trim() : null,
        data.nickName !== undefined ? data.nickName.trim() : null,
        data.gender || null,
        data.dateOfBirth || null,
        data.mobileNumber ? data.mobileNumber.trim() : null,
        data.isWhatsApp !== undefined ? Boolean(data.isWhatsApp) : null,
        data.secondaryMobile !== undefined ? data.secondaryMobile.trim() : null,
        data.isSecondaryWhatsApp !== undefined ? Boolean(data.isSecondaryWhatsApp) : null,
        data.email ? data.email.trim().toLowerCase() : null,
        data.lineId !== undefined ? data.lineId.trim() : null,
        data.pinCode || null,
        data.tier || null,
        data.notes !== undefined ? data.notes : null,
        data.companyTax ? JSON.stringify(data.companyTax) : null,
        data.addresses ? JSON.stringify(data.addresses) : null,
        id
      ]);

      if (result.rows.length > 0) {
        mapped = mapCustomer(result.rows[0]);
      }
    } catch (pgErr) {
      console.warn('[SERVER] PUT /api/customers/:id PG fallback:', pgErr.message);
    }

    // Also update localCustomers
    const existingLocal = (localCustomers || []).find(c => c && c.id === id);
    if (existingLocal || mapped) {
      const updatedCust = mapped || {
        ...existingLocal,
        ...data,
        addresses: Array.isArray(data.addresses) ? data.addresses : (existingLocal?.addresses || []),
        companyTax: data.companyTax ? { ...(existingLocal?.companyTax || {}), ...data.companyTax } : (existingLocal?.companyTax || {})
      };
      localCustomers = [updatedCust, ...(localCustomers || []).filter(c => c && c.id !== id)];
      saveLocalCustomers(localCustomers);
      syncCustomerToTlsCloud(updatedCust, query).catch(() => {});
      return res.json(updatedCust);
    }

    return res.status(404).json({ error: 'Customer not found' });
  } catch (err) {
    console.error('Error updating customer:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    try {
      await query('DELETE FROM customers WHERE id = $1', [id]);
    } catch (pgErr) {}
    localCustomers = (localCustomers || []).filter(c => c && c.id !== id);
    saveLocalCustomers(localCustomers);
    deleteCustomerFromTlsCloud(id).catch(() => {});
    res.json({ success: true, deletedId: id });
  } catch (err) {
    console.error('Error deleting customer:', err);
    res.status(500).json({ error: err.message });
  }
});


// Static assets serving
const rootDir = path.join(__dirname, '..');
const publicDir = rootDir;
const publicFolder = path.join(rootDir, 'public');
const imagesDir = path.join(rootDir, 'images');
const publicImagesDir = path.join(publicFolder, 'images');

// Dedicated static images handler - check both root/images and public/images
app.use('/images', express.static(imagesDir, { maxAge: '365d', immutable: true }));
app.use('/images', express.static(publicImagesDir, { maxAge: '365d', immutable: true }));
app.use('/public/images', express.static(publicImagesDir, { maxAge: '365d', immutable: true }));

// Direct endpoint fallback for image files to prevent falling through to SPA html
app.get(['/images/:file', '/public/images/:file'], (req, res, next) => {
  const file = req.params.file;
  const p1 = path.join(imagesDir, file);
  const p2 = path.join(publicImagesDir, file);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  if (fs.existsSync(p1)) return res.sendFile(p1);
  if (fs.existsSync(p2)) return res.sendFile(p2);
  next();
});

const compressedAssetCache = new Map();

function serveCompressedFile(req, res, filePath, contentType, cacheControl) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;

    const cacheKey = `${filePath}:${stat.mtimeMs}`;
    let entry = compressedAssetCache.get(cacheKey);
    if (!entry) {
      const raw = fs.readFileSync(filePath);
      const gz = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_COMPRESSION });
      let br = null;
      try {
        br = zlib.brotliCompressSync(raw, {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
        });
      } catch (e) {}
      entry = { raw, gz, br };
      if (compressedAssetCache.size > 150) compressedAssetCache.clear();
      compressedAssetCache.set(cacheKey, entry);
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Vary', 'Accept-Encoding');

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (entry.br && /\bbr\b/.test(acceptEncoding)) {
      res.setHeader('Content-Encoding', 'br');
      res.setHeader('Content-Length', entry.br.length);
      res.end(entry.br);
      return true;
    }
    if (/\bgzip\b/.test(acceptEncoding)) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', entry.gz.length);
      res.end(entry.gz);
      return true;
    }
    res.setHeader('Content-Length', entry.raw.length);
    res.end(entry.raw);
    return true;
  } catch (e) {
    return false;
  }
}

// Fast compressed delivery for /dist/*.js and /css/*.css
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const cleanPath = req.path;
  if (cleanPath === '/' || cleanPath === '/index.html') {
    const p1 = path.join(publicFolder, 'index.html');
    const p2 = path.join(publicDir, 'index.html');
    if (serveCompressedFile(req, res, fs.existsSync(p1) ? p1 : p2, 'text/html; charset=UTF-8', 'public, max-age=0, must-revalidate')) {
      return;
    }
  }
  if ((cleanPath.startsWith('/dist/') && cleanPath.endsWith('.js')) || (cleanPath.startsWith('/css/') && cleanPath.endsWith('.css'))) {
    const rel = cleanPath.replace(/^\/+/, '');
    const p1 = path.join(publicFolder, rel);
    const p2 = path.join(publicDir, rel);
    const target = fs.existsSync(p1) ? p1 : p2;
    const mime = cleanPath.endsWith('.js') ? 'application/javascript; charset=UTF-8' : 'text/css; charset=UTF-8';
    if (serveCompressedFile(req, res, target, mime, 'public, max-age=31536000, immutable')) {
      return;
    }
  }
  next();
});

const staticHeadersConfig = (res, filePath) => {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  } else if (
    filePath.includes(path.sep + 'dist' + path.sep) ||
    filePath.includes('/dist/') ||
    filePath.includes(path.sep + 'css' + path.sep) ||
    filePath.includes('/css/') ||
    filePath.includes(path.sep + 'images' + path.sep) ||
    filePath.includes('/images/') ||
    /\.(js|css|png|jpg|jpeg|webp|svg|ico|woff2?)$/i.test(filePath)
  ) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
};

// Serve public directory
app.use(express.static(publicFolder, { setHeaders: staticHeadersConfig }));
app.use(express.static(publicDir, { setHeaders: staticHeadersConfig }));

// Explicit SEO & Crawler Endpoints
app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.sendFile(path.join(publicDir, 'robots.txt'));
});

app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml');
  res.sendFile(path.join(publicDir, 'sitemap.xml'));
});

app.get('/manifest.json', (req, res) => {
  res.type('application/json');
  res.sendFile(path.join(publicDir, 'manifest.json'));
});

// Dedicated Localized Subfolder Landing Pages
app.get(['/bangkok', '/bangkok/'], (req, res) => {
  const target = path.join(publicDir, 'bangkok', 'index.html');
  if (!serveCompressedFile(req, res, target, 'text/html; charset=UTF-8', 'public, max-age=0, must-revalidate')) {
    res.sendFile(target);
  }
});

app.get(['/pattaya', '/pattaya/'], (req, res) => {
  const target = path.join(publicDir, 'pattaya', 'index.html');
  if (!serveCompressedFile(req, res, target, 'text/html; charset=UTF-8', 'public, max-age=0, must-revalidate')) {
    res.sendFile(target);
  }
});

// Fallback for SPA routing
app.get('*', (req, res) => {
  const target = path.join(publicDir, 'index.html');
  if (!serveCompressedFile(req, res, target, 'text/html; charset=UTF-8', 'public, max-age=0, must-revalidate')) {
    res.sendFile(target);
  }
});

if (!process.env.VERCEL) {
  function startServer(portToTry) {
    const server = app.listen(portToTry, () => {
      console.log(`====================================================`);
      console.log(` NoName Laundry Bangkok Server running on port ${portToTry}`);
      console.log(` Connected to Google Cloud SQL (PostgreSQL)`);
      console.log(` Local URL: http://localhost:${portToTry}`);
      console.log(`====================================================`);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const nextPort = Number(portToTry) + 1;
        console.warn(`[SERVER WARNING] Port ${portToTry} is in use. Falling back to port ${nextPort}...`);
        startServer(nextPort);
      } else {
        console.error('[SERVER ERROR]', err);
      }
    });
  }

  startServer(PORT);
}

module.exports = app;