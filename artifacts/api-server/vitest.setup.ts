// Provide a dummy DATABASE_URL so that importing @workspace/db (which
// constructs a pg Pool at module load) doesn't blow up. Pool() is purely
// synchronous configuration — no real connection is opened until a query
// runs, and our tests mock the `db` query executor entirely.
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
}

// Routes that encrypt OAuth state (marketing) need a key; give tests a dummy one.
if (!process.env.SESSION_SECRET && !process.env.MARKETING_TOKEN_KEY) {
  process.env.SESSION_SECRET = "test-session-secret-not-for-production";
}
