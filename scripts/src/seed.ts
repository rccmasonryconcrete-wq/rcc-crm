import { db, pool, companiesTable, clientsTable, jobsTable, estimatesTable, invoicesTable, materialsTable, scheduleTable } from "@workspace/db";
import { randomBytes, scryptSync } from "crypto";

// Same scrypt format the API server uses (artifacts/api-server/src/lib/passwords.ts).
function hashSetupCode(code: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${scryptSync(code, salt, 64).toString("hex")}`;
}

async function seed() {
  console.log("Seeding database...");

  // All seed data belongs to the primary company (RCC Masonry & Concrete, id=1).
  // Upsert the company first so the script works on a completely empty database
  // (clients/jobs/etc. have FKs on companies.id).
  const COMPANY_ID = 1;
  await db
    .insert(companiesTable)
    .values({
      id: COMPANY_ID,
      name: "RCC Masonry & Concrete",
      // Placeholder one-time admin setup code ("0000") for freshly-seeded
      // environments — used with POST /auth/register-admin to create the
      // first personal admin account. Rotate before real use.
      adminSetupCodeHash: hashSetupCode("0000"),
    })
    .onConflictDoNothing({ target: companiesTable.id });
  // Keep the serial sequence ahead of the explicit id so future inserts don't collide.
  await pool.query(
    "SELECT setval(pg_get_serial_sequence('companies', 'id'), GREATEST((SELECT MAX(id) FROM companies), 1))"
  );
  const withCompany = <T,>(rows: T[]): (T & { companyId: number })[] =>
    rows.map((row) => ({ ...row, companyId: COMPANY_ID }));

  // Clients
  const clients = await db.insert(clientsTable).values(withCompany([
    { firstName: "Mike", lastName: "Henderson", company: "Henderson Properties", email: "mike@hendersonprop.com", phone: "555-234-5678", address: "142 Oak Lane", city: "Columbus", state: "OH", zip: "43201", status: "active" },
    { firstName: "Sarah", lastName: "Torres", company: null, email: "storres@gmail.com", phone: "555-876-5432", address: "87 Maple Drive", city: "Columbus", state: "OH", zip: "43215", status: "active" },
    { firstName: "Dan", lastName: "Kowalski", company: "Kowalski Commercial", email: "dan@kowalskicommercial.com", phone: "555-345-6789", address: "2001 Industrial Blvd", city: "Dublin", state: "OH", zip: "43016", status: "active" },
    { firstName: "Lisa", lastName: "Park", company: null, email: "lpark@yahoo.com", phone: "555-567-8901", address: "330 Elm Street", city: "Westerville", state: "OH", zip: "43081", status: "active" },
    { firstName: "Bob", lastName: "Martinez", company: "Martinez Rentals", email: "bob@martinezrentals.com", phone: "555-456-7890", address: "101 Commerce Way", city: "Grove City", state: "OH", zip: "43123", status: "active" },
  ])).returning();

  // Jobs
  const jobs = await db.insert(jobsTable).values(withCompany([
    {
      title: "Driveway Replacement",
      clientId: clients[0].id,
      jobType: "concrete",
      status: "in_progress",
      address: "142 Oak Lane",
      city: "Columbus",
      state: "OH",
      startDate: "2026-03-15",
      endDate: "2026-03-20",
      squareFootage: "640",
      concreteDepth: "4",
      concreteMix: "4000psi",
      estimatedYards: "8",
      totalValue: "4800",
      phase: "pour",
      crew: "Team A",
      notes: "Standard residential driveway, broom finish",
    },
    {
      title: "Patio & Walkway",
      clientId: clients[1].id,
      jobType: "stamped concrete",
      status: "scheduled",
      address: "87 Maple Drive",
      city: "Columbus",
      state: "OH",
      startDate: "2026-03-25",
      endDate: "2026-03-28",
      squareFootage: "480",
      concreteDepth: "4",
      concreteMix: "4000psi",
      estimatedYards: "6",
      totalValue: "9600",
      phase: "prep",
      crew: "Team B",
      notes: "Ashlar slate pattern, charcoal color",
    },
    {
      title: "Commercial Warehouse Foundation",
      clientId: clients[2].id,
      jobType: "concrete",
      status: "pending",
      address: "2001 Industrial Blvd",
      city: "Dublin",
      state: "OH",
      startDate: "2026-04-05",
      squareFootage: "5200",
      concreteDepth: "6",
      concreteMix: "5000psi",
      estimatedYards: "97",
      totalValue: "58000",
      phase: "prep",
      crew: "Team A",
      notes: "Requires rebar grid 12\" OC, vapor barrier",
    },
    {
      title: "Block Retaining Wall",
      clientId: clients[3].id,
      jobType: "block",
      status: "completed",
      address: "330 Elm Street",
      city: "Westerville",
      state: "OH",
      startDate: "2026-03-01",
      endDate: "2026-03-08",
      squareFootage: "180",
      totalValue: "7200",
      phase: "cleanup",
      crew: "Team B",
      notes: "6 course concrete block, deadman anchors every 8 ft",
    },
    {
      title: "Parking Lot Repair",
      clientId: clients[4].id,
      jobType: "repair",
      status: "in_progress",
      address: "101 Commerce Way",
      city: "Grove City",
      state: "OH",
      startDate: "2026-03-18",
      endDate: "2026-03-22",
      squareFootage: "1200",
      concreteDepth: "4",
      concreteMix: "4000psi",
      estimatedYards: "15",
      totalValue: "8400",
      phase: "pour",
      crew: "Team A",
      notes: "Saw cut and remove deteriorated sections",
    },
  ])).returning();

  // Estimates
  const estimates = await db.insert(estimatesTable).values(withCompany([
    {
      estimateNumber: "EST-0001",
      clientId: clients[0].id,
      jobId: jobs[0].id,
      title: "Driveway Replacement",
      status: "approved",
      taxRate: "0.075",
      subtotal: "4476.64",
      taxAmount: "335.75",
      total: "4812.39",
      lineItems: [
        { description: "Excavation & Demo (640 sq ft)", quantity: 640, unit: "sq ft", unitPrice: 1.50, total: 960 },
        { description: "4000psi Concrete (8 yards)", quantity: 8, unit: "yard", unitPrice: 145, total: 1160 },
        { description: "Labor - Pour & Finish", quantity: 640, unit: "sq ft", unitPrice: 3.25, total: 2080 },
        { description: "Wire mesh reinforcement", quantity: 640, unit: "sq ft", unitPrice: 0.42, total: 268.80 },
        { description: "Expansion joint material", quantity: 4, unit: "each", unitPrice: 2.21, total: 8.84 },
      ],
      validUntil: "2026-04-01",
    },
    {
      estimateNumber: "EST-0002",
      clientId: clients[1].id,
      jobId: jobs[1].id,
      title: "Stamped Patio & Walkway",
      status: "sent",
      taxRate: "0.075",
      subtotal: "8930",
      taxAmount: "669.75",
      total: "9599.75",
      lineItems: [
        { description: "Excavation & Grading (480 sq ft)", quantity: 480, unit: "sq ft", unitPrice: 2.00, total: 960 },
        { description: "4000psi Concrete (6 yards)", quantity: 6, unit: "yard", unitPrice: 145, total: 870 },
        { description: "Stamping - Ashlar Slate Pattern", quantity: 480, unit: "sq ft", unitPrice: 12, total: 5760 },
        { description: "Color release agent", quantity: 480, unit: "sq ft", unitPrice: 0.75, total: 360 },
        { description: "Sealer application", quantity: 480, unit: "sq ft", unitPrice: 2.00, total: 960 },
      ],
      validUntil: "2026-04-15",
    },
    {
      estimateNumber: "EST-0003",
      clientId: clients[2].id,
      jobId: jobs[2].id,
      title: "Warehouse Foundation",
      status: "draft",
      taxRate: "0.075",
      subtotal: "53950",
      taxAmount: "4046.25",
      total: "57996.25",
      lineItems: [
        { description: "Excavation (5200 sq ft)", quantity: 5200, unit: "sq ft", unitPrice: 2.50, total: 13000 },
        { description: "5000psi Concrete (97 yards)", quantity: 97, unit: "yard", unitPrice: 165, total: 16005 },
        { description: "Rebar #4 12\" OC", quantity: 5200, unit: "sq ft", unitPrice: 1.85, total: 9620 },
        { description: "Vapor barrier", quantity: 5200, unit: "sq ft", unitPrice: 0.35, total: 1820 },
        { description: "Labor - Pour & Finish", quantity: 5200, unit: "sq ft", unitPrice: 2.60, total: 13520 },
      ],
      validUntil: "2026-05-01",
    },
  ])).returning();

  // Invoices
  await db.insert(invoicesTable).values(withCompany([
    {
      invoiceNumber: "INV-0001",
      clientId: clients[3].id,
      jobId: jobs[3].id,
      title: "Block Retaining Wall",
      status: "paid",
      taxRate: "0.075",
      subtotal: "6697.67",
      taxAmount: "502.33",
      total: "7200",
      amountPaid: "7200",
      balance: "0",
      paidDate: "2026-03-12",
      lineItems: [
        { description: "Concrete block material (6 course)", quantity: 180, unit: "sq ft", unitPrice: 18, total: 3240 },
        { description: "Mortar & grout", quantity: 20, unit: "bag", unitPrice: 8.50, total: 170 },
        { description: "Deadman anchors", quantity: 24, unit: "each", unitPrice: 12, total: 288 },
        { description: "Labor", quantity: 180, unit: "sq ft", unitPrice: 17.77, total: 3199.67 },
      ],
    },
    {
      invoiceNumber: "INV-0002",
      clientId: clients[0].id,
      jobId: jobs[0].id,
      estimateId: estimates[0].id,
      title: "Driveway Replacement - Deposit",
      status: "partial",
      taxRate: "0.075",
      subtotal: "4476.64",
      taxAmount: "335.75",
      total: "4812.39",
      amountPaid: "2400",
      balance: "2412.39",
      dueDate: "2026-03-30",
      lineItems: [
        { description: "Excavation & Demo (640 sq ft)", quantity: 640, unit: "sq ft", unitPrice: 1.50, total: 960 },
        { description: "4000psi Concrete (8 yards)", quantity: 8, unit: "yard", unitPrice: 145, total: 1160 },
        { description: "Labor - Pour & Finish", quantity: 640, unit: "sq ft", unitPrice: 3.25, total: 2080 },
        { description: "Wire mesh reinforcement", quantity: 640, unit: "sq ft", unitPrice: 0.42, total: 268.80 },
        { description: "Expansion joint material", quantity: 4, unit: "each", unitPrice: 2.21, total: 8.84 },
      ],
    },
    {
      invoiceNumber: "INV-0003",
      clientId: clients[4].id,
      jobId: jobs[4].id,
      title: "Parking Lot Repair",
      status: "sent",
      taxRate: "0.075",
      subtotal: "7813.95",
      taxAmount: "586.05",
      total: "8400",
      amountPaid: "0",
      balance: "8400",
      dueDate: "2026-04-10",
      lineItems: [
        { description: "Saw cut & demo (1200 sq ft)", quantity: 1200, unit: "sq ft", unitPrice: 2.25, total: 2700 },
        { description: "4000psi Concrete (15 yards)", quantity: 15, unit: "yard", unitPrice: 145, total: 2175 },
        { description: "Labor - Pour & Finish", quantity: 1200, unit: "sq ft", unitPrice: 2.45, total: 2940 },
      ],
    },
  ]));

  // Materials inventory
  await db.insert(materialsTable).values(withCompany([
    { name: "Ready-Mix Concrete 4000psi", category: "concrete", unit: "yard", unitCost: "145", quantity: "25", supplier: "Central Ready Mix" },
    { name: "Ready-Mix Concrete 5000psi", category: "concrete", unit: "yard", unitCost: "165", quantity: "10", supplier: "Central Ready Mix" },
    { name: "Ready-Mix Concrete 3000psi", category: "concrete", unit: "yard", unitCost: "128", quantity: "15", supplier: "Buckeye Concrete" },
    { name: "Rebar #4 (20ft)", category: "rebar", unit: "each", unitCost: "8.75", quantity: "200", supplier: "Steel Supply Co" },
    { name: "Rebar #5 (20ft)", category: "rebar", unit: "each", unitCost: "12.50", quantity: "100", supplier: "Steel Supply Co" },
    { name: "Concrete Block 8\"x8\"x16\"", category: "block", unit: "each", unitCost: "2.85", quantity: "500", supplier: "Midwest Block" },
    { name: "Type S Mortar (80lb bag)", category: "mortar", unit: "bag", unitCost: "8.50", quantity: "150", supplier: "Midwest Block" },
    { name: "Mason Sand (ton)", category: "aggregate", unit: "ton", unitCost: "28", quantity: "20", supplier: "Quarry Supply" },
    { name: "Gravel #57 (ton)", category: "aggregate", unit: "ton", unitCost: "32", quantity: "30", supplier: "Quarry Supply" },
    { name: "Concrete Pavers 6\"x9\"", category: "pavers", unit: "sq ft", unitCost: "4.25", quantity: "800", supplier: "Paver World" },
    { name: "Stamped Concrete Color Release", category: "concrete", unit: "lb", unitCost: "3.50", quantity: "50", supplier: "Proline Stamps" },
    { name: "Concrete Sealer - Solvent Based", category: "concrete", unit: "each", unitCost: "68", quantity: "12", supplier: "Proline Stamps" },
    { name: "Wire Mesh 6x6 W1.4 (5x10 sheet)", category: "rebar", unit: "each", unitCost: "18", quantity: "80", supplier: "Steel Supply Co" },
    { name: "Vapor Barrier 6mil (500 sq ft roll)", category: "concrete", unit: "each", unitCost: "45", quantity: "10", supplier: "Building Supply Plus" },
    { name: "Expansion Joint Material (10ft)", category: "concrete", unit: "each", unitCost: "3.25", quantity: "100", supplier: "Building Supply Plus" },
  ]));

  // Schedule entries
  const today = new Date();
  const fmt = (d: Date) => d.toISOString().split("T")[0];
  const addDays = (d: Date, n: number) => { const dd = new Date(d); dd.setDate(dd.getDate() + n); return dd; };

  await db.insert(scheduleTable).values(withCompany([
    { jobId: jobs[0].id, title: "Driveway Pour - Henderson", date: fmt(today), startTime: "07:00", endTime: "15:00", crew: "Team A", type: "job" },
    { jobId: jobs[4].id, title: "Parking Lot - Martinez (Day 2)", date: fmt(today), startTime: "07:30", endTime: "16:00", crew: "Team A", type: "job" },
    { jobId: jobs[1].id, title: "Patio - Torres (Site Prep)", date: fmt(addDays(today, 2)), startTime: "08:00", endTime: "14:00", crew: "Team B", type: "job" },
    { title: "Concrete Delivery - Central Ready Mix", date: fmt(addDays(today, 2)), startTime: "06:30", crew: "Team A", type: "delivery" },
    { jobId: jobs[2].id, title: "Warehouse Foundation - Pre-pour Inspection", date: fmt(addDays(today, 7)), startTime: "09:00", endTime: "10:30", type: "inspection", notes: "City inspector required" },
    { jobId: jobs[1].id, title: "Patio Pour - Torres", date: fmt(addDays(today, 3)), startTime: "07:00", endTime: "16:00", crew: "Team B", type: "job" },
  ]));

  console.log("✅ Database seeded successfully!");
  process.exit(0);
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
