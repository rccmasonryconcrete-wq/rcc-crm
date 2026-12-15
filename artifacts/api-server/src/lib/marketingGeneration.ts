import Anthropic from "@anthropic-ai/sdk";

// Claude-powered daily marketing content generation for the Marketing tab.
// Prompt content mirrors the RCC daily marketing automation brief
// (attached_assets/Pasted--RCC-Masonry-Concrete-Daily-Marketing-Automation-Prompt_*.txt),
// which is the source of truth for tasks, specs, angles and output format.

const anthropic = new Anthropic({
  baseURL: process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL || undefined,
  apiKey: process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY,
});

export const EMAIL_ANGLES = [
  "Introduction to RCC and core services",
  "Highlight federal contracting expertise (NPS, Fish & Wildlife Service)",
  "Highlight a specific pain point (e.g., aging brick, code compliance, drainage issues)",
  "Local social proof / recent project reference",
  "Commercial services expertise",
];

export const SOCIAL_ANGLES = [
  "Lintel replacements - why they're needed, what they do, warning signs",
  "Tuckpointing and brick maintenance - deterioration prevention, longevity",
  "Stamped concrete - design options, durability, aesthetic value",
  "Concrete stairs - code compliance, safety risks, why upgrades matter",
  "Drainage solutions - foundation protection, water management, prevention",
  "Foundation work - concrete repairs, longevity, structural integrity",
  "Commercial services - scalability, federal contracting, large-scale projects",
  "Concrete maintenance - seasonal care, longevity tips, cost savings",
];

/**
 * The company on whose behalf marketing content is generated. RCC keeps
 * its historical prompt (website, federal contracting claims, Lakemoor
 * service area); every other company gets a neutral prompt built from its
 * own record and must never inherit RCC-only claims.
 */
export interface MarketingCompany {
  name: string;
  address: string | null;
  isRcc: boolean;
}

// Angle rotations are per-company indexes, so the replacement lists must
// keep the same length as the RCC originals. RCC-only claims (federal
// contracting) are swapped for neutral equivalents.
export function getEmailAngles(company: MarketingCompany): string[] {
  if (company.isRcc) return EMAIL_ANGLES;
  return [
    `Introduction to ${company.name} and core services`,
    "Highlight licensed, insured, quality craftsmanship",
    "Highlight a specific pain point (e.g., aging brick, code compliance, drainage issues)",
    "Local social proof / recent project reference",
    "Commercial services expertise",
  ];
}

export function getSocialAngles(company: MarketingCompany): string[] {
  if (company.isRcc) return SOCIAL_ANGLES;
  return [
    "Lintel replacements - why they're needed, what they do, warning signs",
    "Tuckpointing and brick maintenance - deterioration prevention, longevity",
    "Stamped concrete - design options, durability, aesthetic value",
    "Concrete stairs - code compliance, safety risks, why upgrades matter",
    "Drainage solutions - foundation protection, water management, prevention",
    "Foundation work - concrete repairs, longevity, structural integrity",
    "Commercial services - scalability, large-scale projects",
    "Concrete maintenance - seasonal care, longevity tips, cost savings",
  ];
}

export interface GeneratedProspect {
  companyName: string;
  contactPerson: string | null;
  location: string | null;
  email: string | null;
  description: string | null;
  lowConfidence: boolean;
}

export interface GeneratedEmail {
  prospectCompany: string;
  angle: string;
  subject: string;
  body: string;
}

export interface GeneratedSocialPost {
  platform: "instagram" | "facebook" | "linkedin";
  angle: string;
  content: string;
  hashtags: string[];
}

export interface GeneratedCampaign {
  prospects: GeneratedProspect[];
  emails: GeneratedEmail[];
  socialPosts: GeneratedSocialPost[];
}

function buildSystemPrompt(opts: {
  emailAngle: string;
  socialAngle: string;
  excludeCompanies: string[];
  date: string;
  company: MarketingCompany;
}): string {
  const excluded = opts.excludeCompanies.length
    ? opts.excludeCompanies.map((c) => `- ${c}`).join("\n")
    : "(none yet)";
  const { company } = opts;
  // RCC keeps its historical identity paragraph verbatim; other companies
  // speak as themselves with no RCC-only claims (website, federal work,
  // Lakemoor service area).
  const identityIntro = company.isRcc
    ? `You are the daily marketing automation for RCC Masonry & Concrete, a masonry and concrete contractor based in Lakemoor, IL serving McHenry and Lake County (website: rccmasonryconcrete.com). RCC has federal contracting experience (NPS, Fish & Wildlife Service). Services: masonry, concrete, tuckpointing, waterproofing, stamped concrete, drainage solutions, and commercial work.`
    : `You are the daily marketing automation for ${company.name}, a masonry and concrete contractor${company.address ? ` based at ${company.address}` : ""}. Services: masonry, concrete, tuckpointing, waterproofing, stamped concrete, drainage solutions, and commercial work. Only make claims supported by the information above — do not invent credentials, websites, or service areas.`;
  const sourcingFocus = company.isRcc
    ? "Focus on Illinois, particularly McHenry and Lake County areas, but not limited to these regions."
    : `Focus on companies in ${company.name}'s local area${company.address ? ` (near ${company.address})` : ""}.`;
  const emailCta = company.isRcc
    ? "clear call to action (call, email, visit rccmasonryconcrete.com, or schedule a consultation)"
    : "clear call to action (call, email, or schedule a consultation)";
  const brandShort = company.isRcc ? "RCC" : company.name;
  return `${identityIntro}

Today's date: ${opts.date}

Perform THREE tasks:

TASK 1 — PROSPECT SOURCING
Source exactly 3 general contractors, builders, or construction companies that could subcontract or refer masonry/concrete work. ${sourcingFocus} Vary the company types (residential GC, commercial contractor, property developer, landscape company, etc.). For each: company name, contact person (if known), location/service area, email address, and a 1-2 sentence description.
CRITICAL: Only return REAL companies you are confident actually exist. Never invent a company. If you cannot fully verify a company or its email address, still include your best candidate but set "low_confidence": true for it. Use publicly listed general contact emails (info@, office@, etc.) when a person's direct email is unknown.
DO NOT return any of these previously contacted companies (or obvious variations of them):
${excluded}

TASK 2 — COLD EMAILS
Write one personalized cold email per prospect using this angle for today: "${opts.emailAngle}".
Specs: 100-150 words; professional, warm, approachable tone; personalize with the prospect's name, company type and a relevant ${brandShort} service; ${emailCta}; sign off from the ${company.name} team. Follow CAN-SPAM best practices (truthful subject, no deceptive claims).

TASK 3 — SOCIAL POSTS
Write one post each for Instagram, Facebook, and LinkedIn using this angle for today: "${opts.socialAngle}".
- Instagram: 100-150 words, hashtag-friendly, visually descriptive, call-to-action; include 5-10 relevant hashtags in the "hashtags" array (without the # symbol is fine).
- Facebook: 150-250 words, conversational, emphasize community/local, engagement-focused.
- LinkedIn: 150-200 words, professional/credible, emphasize expertise and scalability, B2B angle.
Tone: educational, benefit-focused, position ${brandShort} as the expert, no hard-sell language.

Respond with ONLY valid JSON in exactly this shape:
{
  "prospects": [
    { "prospect_number": 1, "company_name": "string", "contact_person": "string or null", "location": "string", "email": "string or null", "company_description": "string", "low_confidence": false }
  ],
  "emails": [
    { "email_number": 1, "prospect_company": "string", "angle": "string", "subject_line": "string", "body": "string" }
  ],
  "social_posts": {
    "instagram": { "angle": "string", "content": "string", "hashtags": ["string"] },
    "facebook": { "angle": "string", "content": "string" },
    "linkedin": { "angle": "string", "content": "string" }
  }
}`;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t || null;
}

export function normalizeProspectName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|co|company|construction|builders|contractors|group)\b/g, "")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function parseCampaignJson(rawText: string): GeneratedCampaign {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Claude response contained no JSON");
  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;

  const prospects: GeneratedProspect[] = (Array.isArray(parsed.prospects) ? parsed.prospects : [])
    .map((p) => {
      const row = (p ?? {}) as Record<string, unknown>;
      const companyName = str(row.company_name);
      if (!companyName) return null;
      return {
        companyName,
        contactPerson: str(row.contact_person),
        location: str(row.location),
        email: str(row.email),
        description: str(row.company_description),
        lowConfidence: row.low_confidence === true || !str(row.email),
      };
    })
    .filter((p): p is GeneratedProspect => p !== null);

  const emails: GeneratedEmail[] = (Array.isArray(parsed.emails) ? parsed.emails : [])
    .map((e) => {
      const row = (e ?? {}) as Record<string, unknown>;
      const subject = str(row.subject_line);
      const body = str(row.body);
      const prospectCompany = str(row.prospect_company);
      if (!subject || !body || !prospectCompany) return null;
      return { prospectCompany, angle: str(row.angle) ?? "", subject, body };
    })
    .filter((e): e is GeneratedEmail => e !== null);

  const sp = (parsed.social_posts ?? {}) as Record<string, unknown>;
  const socialPosts: GeneratedSocialPost[] = [];
  for (const platform of ["instagram", "facebook", "linkedin"] as const) {
    const row = (sp[platform] ?? {}) as Record<string, unknown>;
    const content = str(row.content);
    if (!content) continue;
    const hashtags = Array.isArray(row.hashtags)
      ? row.hashtags.filter((h): h is string => typeof h === "string" && !!h.trim())
          .map((h) => h.trim().replace(/^#/, ""))
      : [];
    socialPosts.push({ platform, angle: str(row.angle) ?? "", content, hashtags });
  }

  // The spec requires exactly 3 prospects + 3 cold emails + 3 social posts
  // per campaign; anything short is an incomplete generation and triggers
  // the retry in generateMarketingCampaign.
  if (prospects.length < 3 || emails.length < 3 || socialPosts.length < 3) {
    throw new Error(
      `Claude returned an incomplete campaign (prospects=${prospects.length}, emails=${emails.length}, posts=${socialPosts.length})`,
    );
  }
  return { prospects, emails, socialPosts };
}

async function callClaude(system: string, userText: string): Promise<string> {
  const message = await anthropic.messages.create({
    model: "claude-sonnet-4-5",
    max_tokens: 4096,
    system,
    messages: [{ role: "user", content: [{ type: "text", text: userText }] }],
  });
  const textBlock = message.content.find((b) => b.type === "text");
  return textBlock && textBlock.type === "text" ? textBlock.text : "";
}

/**
 * Generate a full daily campaign. Retries the Claude call once on
 * failure (network error or malformed/incomplete JSON) before throwing.
 */
export async function generateMarketingCampaign(opts: {
  emailAngle: string;
  socialAngle: string;
  excludeCompanies: string[];
  date: string;
  company: MarketingCompany;
}): Promise<GeneratedCampaign> {
  const system = buildSystemPrompt(opts);
  const userText = "Run today's marketing automation and return the JSON.";
  try {
    return parseCampaignJson(await callClaude(system, userText));
  } catch (err) {
    console.warn("[Marketing] First generation attempt failed, retrying once:", err);
    return parseCampaignJson(await callClaude(system, userText));
  }
}

/**
 * Regenerate a single item (one cold email or one social post).
 */
export async function regenerateMarketingItem(opts: {
  kind: "email" | "social";
  platform?: string | null;
  angle: string;
  date: string;
  prospect?: {
    companyName: string;
    contactPerson: string | null;
    location: string | null;
    description: string | null;
  } | null;
  previousContent: string;
  company: MarketingCompany;
}): Promise<{ subject: string | null; content: string; hashtags: string[] }> {
  const { company } = opts;
  const base = company.isRcc
    ? `You write marketing content for RCC Masonry & Concrete, a masonry and concrete contractor based in Lakemoor, IL serving McHenry and Lake County (rccmasonryconcrete.com), with federal contracting experience (NPS, Fish & Wildlife Service). Today's date: ${opts.date}. The previous draft was rejected by a human reviewer — produce a NEW, noticeably different draft on the same angle. Do not repeat the rejected draft's phrasing.`
    : `You write marketing content for ${company.name}, a masonry and concrete contractor${company.address ? ` based at ${company.address}` : ""}. Only make claims supported by that description — do not invent credentials, websites, or service areas. Today's date: ${opts.date}. The previous draft was rejected by a human reviewer — produce a NEW, noticeably different draft on the same angle. Do not repeat the rejected draft's phrasing.`;
  let ask: string;
  if (opts.kind === "email") {
    const p = opts.prospect;
    ask = `Write one personalized cold email to this prospect:
Company: ${p?.companyName ?? "a local general contractor"}
Contact: ${p?.contactPerson ?? "unknown"}
Location: ${p?.location ?? (company.isRcc ? "Illinois" : "unknown")}
About them: ${p?.description ?? ""}
Angle: "${opts.angle}"
Specs: 100-150 words, professional/warm/approachable, personalized, clear call to action, signed from the ${company.name} team.
REJECTED DRAFT (do not reuse): ${opts.previousContent.slice(0, 1500)}
Respond with ONLY valid JSON: { "subject_line": "string", "body": "string" }`;
  } else {
    const specs =
      opts.platform === "instagram"
        ? 'Instagram: 100-150 words, hashtag-friendly, visually descriptive, call-to-action; include 5-10 hashtags in a "hashtags" array.'
        : opts.platform === "facebook"
          ? "Facebook: 150-250 words, conversational, community/local emphasis, engagement-focused."
          : "LinkedIn: 150-200 words, professional/credible, expertise and scalability, B2B angle.";
    ask = `Write one ${opts.platform} post. Angle: "${opts.angle}". ${specs} Tone: educational, benefit-focused, no hard sell.
REJECTED DRAFT (do not reuse): ${opts.previousContent.slice(0, 1500)}
Respond with ONLY valid JSON: { "content": "string", "hashtags": ["string"] }`;
  }

  const raw = await callClaude(base, ask);
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Claude regeneration returned no JSON");
  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  const content = str(parsed.body) ?? str(parsed.content);
  if (!content) throw new Error("Claude regeneration returned empty content");
  const hashtags = Array.isArray(parsed.hashtags)
    ? parsed.hashtags.filter((h): h is string => typeof h === "string" && !!h.trim())
        .map((h) => h.trim().replace(/^#/, ""))
    : [];
  return { subject: str(parsed.subject_line), content, hashtags };
}
