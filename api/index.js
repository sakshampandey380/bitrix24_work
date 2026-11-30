const TOKEN = process.env.API_TOKEN || "ooobs-task-2026";
const BASE_URL = "https://test.ooobs.ru/api/v3";

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 11 && (digits.startsWith("7") || digits.startsWith("8"))) {
    return "+7" + digits.slice(1);
  }
  if (digits.length === 10 && digits.startsWith("9")) {
    return "+7" + digits;
  }
  return null;
}

function normalizeEmail(raw) {
  if (!raw) return null;
  const clean = String(raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean) ? clean : null;
}

async function fetchAllPages(endpoint) {
  let page = 1;
  let totalPages = 1;
  const allItems = [];

  while (page <= totalPages) {
    const res = await fetch(`${BASE_URL}/${endpoint}?page=${page}&token=${TOKEN}`, {
      headers: { "X-Auth-Token": TOKEN }
    });
    if (!res.ok) throw new Error(`Failed ${endpoint} page ${page}: ${res.status}`);
    const data = await res.json();
    totalPages = data.total_pages || 1;
    if (Array.isArray(data.items)) allItems.push(...data.items);
    page++;
  }
  return allItems;
}

export async function buildMergedData() {
  const [crmRaw, erpRaw] = await Promise.all([
    fetchAllPages("crm"),
    fetchAllPages("erp")
  ]);

  const crm_fetched = crmRaw.length;
  const erp_fetched = erpRaw.length;
  let records_dropped = 0;
  const validRecords = [];

  // 1. Normalize & Filter CRM
  for (const item of crmRaw) {
    if (String(item.status || "").toLowerCase() === "spam") {
      records_dropped++;
      continue;
    }
    const p = normalizePhone(item.phone);
    const e = normalizeEmail(item.email);
    const phones = p ? [p] : [];
    const emails = e ? [e] : [];

    if (phones.length === 0 && emails.length === 0) {
      records_dropped++;
      continue;
    }

    validRecords.push({
      source: "crm",
      name: String(item.name || "").trim(),
      phones,
      emails,
      amount: Number(item.amount) || 0,
      timestamp: item.updated_at ? new Date(item.updated_at).getTime() : 0
    });
  }

  // 2. Normalize & Filter ERP
  for (const item of erpRaw) {
    const rawPhones = item.contacts?.phones || [];
    const rawEmails = item.contacts?.emails || [];
    const phones = [...new Set(rawPhones.map(normalizePhone).filter(Boolean))];
    const emails = [...new Set(rawEmails.map(normalizeEmail).filter(Boolean))];

    if (phones.length === 0 && emails.length === 0) {
      records_dropped++;
      continue;
    }

    validRecords.push({
      source: "erp",
      name: String(item.full_name || "").trim(),
      phones,
      emails,
      amount: Number(item.balance) || 0,
      timestamp: item.changed ? new Date(item.changed).getTime() : 0
    });
  }

  // 3. Detect Shared / Trap Contacts (appearing across 3+ different records/names)
  const contactMap = new Map();
  validRecords.forEach((rec, idx) => {
    const keys = [
      ...rec.phones.map((p) => `phone:${p}`),
      ...rec.emails.map((e) => `email:${e}`)
    ];
    for (const k of keys) {
      if (!contactMap.has(k)) contactMap.set(k, []);
      contactMap.get(k).push(idx);
    }
  });

  const trapContacts = new Set();
  for (const [contactKey, indices] of contactMap.entries()) {
    const distinctNames = new Set(
      indices.map((i) => validRecords[i].name.toLowerCase()).filter(Boolean)
    );
    // Shared/trap if linked to 3+ records with different names (or 3+ records total)
    if (indices.length >= 3 && distinctNames.size >= 3) {
      trapContacts.add(contactKey);
    }
  }

  // 4. Union-Find (Disjoint Set) for Transitive Merging (ignoring traps)
  const parent = validRecords.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootA] = rootB;
  };

  for (const [contactKey, indices] of contactMap.entries()) {
    if (trapContacts.has(contactKey)) continue;
    for (let i = 1; i < indices.length; i++) {
      union(indices[0], indices[i]);
    }
  }

  // 5. Group Connected Components
  const groups = new Map();
  validRecords.forEach((rec, idx) => {
    const root = find(idx);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(rec);
  });

  const clients = [];
  for (const group of groups.values()) {
    // Sort newest first to pick latest name
    group.sort((a, b) => b.timestamp - a.timestamp);
    const latestName = group.find((r) => r.name)?.name || "Unknown";

    const phoneSet = new Set();
    const emailSet = new Set();
    const sourceSet = new Set();
    let totalAmount = 0;

    for (const rec of group) {
      totalAmount += rec.amount;
      sourceSet.add(rec.source);
      rec.phones.forEach((p) => {
        if (!trapContacts.has(`phone:${p}`)) phoneSet.add(p);
      });
      rec.emails.forEach((e) => {
        if (!trapContacts.has(`email:${e}`)) emailSet.add(e);
      });
    }

    clients.push({
      name: latestName,
      phones: [...phoneSet].sort(),
      emails: [...emailSet].sort(),
      amount: Math.round(totalAmount * 100) / 100,
      sources: [...sourceSet].sort()
    });
  }

  const duplicates_merged = validRecords.length - clients.length;

  return {
    payload: {
      clients,
      stats: {
        crm_fetched,
        erp_fetched,
        records_dropped,
        duplicates_merged,
        unique_clients: clients.length
      }
    },
    trapContacts: [...trapContacts].map((k) => k.replace(/^(phone|email):/, ""))
  };
}

// Vercel Serverless Handler
export default async function handler(req, res) {
  try {
    const { payload } = await buildMergedData();
    res.setHeader("Content-Type", "application/json");
    res.status(200).json(payload);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// Local CLI Runner (prints form answers to terminal)
if (process.argv[1]?.endsWith("index.js")) {
  buildMergedData().then(({ payload, trapContacts }) => {
    console.log("=== STATS ===");
    console.log(JSON.stringify(payload.stats, null, 2));
    console.log("\n=== TRAP CONTACTS (Copy for Box 3) ===");
    console.log(trapContacts.join(", "));
  });
}