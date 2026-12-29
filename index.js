import "dotenv/config";
import axios from "axios";
import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POSTS_FILE = path.join(__dirname, "posts.json");
const LINKEDIN_UGC_URL = "https://api.linkedin.com/v2/ugcPosts";
const PORT = Number(process.env.PORT || 3000);

async function loadPosts() {
  const raw = await fs.readFile(POSTS_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("posts.json must contain a JSON array of post objects.");
  }
  return parsed;
}

async function savePosts(posts) {
  await fs.writeFile(POSTS_FILE, `${JSON.stringify(posts, null, 2)}\n`, "utf8");
}

async function publishToLinkedIn(text) {
  const personId = process.env.LINKEDIN_PERSON_ID?.trim();
  const accessToken = process.env.LINKEDIN_ACCESS_TOKEN?.trim();

  if (!personId || !accessToken) {
    throw new Error(
      "Missing required env vars: LINKEDIN_PERSON_ID and/or LINKEDIN_ACCESS_TOKEN."
    );
  }

  const author = personId.startsWith("urn:li:person:")
    ? personId
    : `urn:li:person:${personId}`;

  const payload = {
    author,
    lifecycleState: "PUBLISHED",
    specificContent: {
      "com.linkedin.ugc.ShareContent": {
        shareCommentary: {
          text,
        },
        shareMediaCategory: "NONE",
      },
    },
    visibility: {
      "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC",
    },
  };

  const response = await axios.post(LINKEDIN_UGC_URL, payload, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "X-Restli-Protocol-Version": "2.0.0",
    },
    timeout: 15000,
  });

  return response.data;
}

async function runNextPost() {
  const posts = await loadPosts();
  const nextPost = posts.find((post) => post.posted === false);

  if (!nextPost) {
    return {
      ok: true,
      posted: false,
      message: "No unposted drafts remaining in posts.json.",
    };
  }

  const linkedInResponse = await publishToLinkedIn(nextPost.text);

  nextPost.posted = true;
  nextPost.postedAt = new Date().toISOString();
  await savePosts(posts);

  return {
    ok: true,
    posted: true,
    id: nextPost.id,
    postedAt: nextPost.postedAt,
    linkedInPostId: linkedInResponse?.id || null,
  };
}

function verifyCronSecret(req, res, next) {
  const configuredSecret = process.env.CRON_SECRET?.trim();
  if (!configuredSecret) {
    return res.status(500).json({
      ok: false,
      error: "CRON_SECRET is not configured on the server.",
    });
  }

  const headerSecret = req.get("x-cron-secret")?.trim();
  const querySecret =
    typeof req.query.secret === "string" ? req.query.secret.trim() : undefined;
  const providedSecret = headerSecret || querySecret;

  if (!providedSecret || providedSecret !== configuredSecret) {
    return res.status(401).json({
      ok: false,
      error: "Unauthorized: invalid or missing cron secret.",
    });
  }

  return next();
}

const isCronMode = process.argv.includes("--cron");

if (isCronMode) {
  runNextPost()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      const details = err?.response?.data || err?.message || String(err);
      console.error("Cron post failed:", details);
      process.exit(1);
    });
} else {
  const app = express();
  app.use(express.json());

  app.get("/", (_req, res) => {
    res.json({ ok: true, service: "LinkedIn Auto-Poster" });
  });

  app.post("/run-post", verifyCronSecret, async (_req, res) => {
    try {
      const result = await runNextPost();
      return res.json(result);
    } catch (err) {
      const details = err?.response?.data || err?.message || String(err);
      console.error("POST /run-post failed:", details);
      return res.status(500).json({
        ok: false,
        error: typeof details === "string" ? details : JSON.stringify(details),
      });
    }
  });

  app.listen(PORT, () => {
    console.log(`LinkedIn Auto-Poster listening on port ${PORT}`);
  });
}
