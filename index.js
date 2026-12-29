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

const GITHUB_TOKEN = process.env.GITHUB_TOKEN?.trim() || "";
const GITHUB_REPO =
  process.env.GITHUB_REPO?.trim() || "dnvsaikiran/linkedin-auto-poster";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH?.trim() || "main";
const GITHUB_POSTS_PATH = process.env.GITHUB_POSTS_PATH?.trim() || "posts.json";

function githubHeaders() {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function loadPosts() {
  if (GITHUB_TOKEN) {
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_POSTS_PATH}`;
    const res = await axios.get(url, {
      headers: githubHeaders(),
      params: { ref: GITHUB_BRANCH },
      timeout: 20000,
    });
    const decoded = Buffer.from(res.data.content, "base64").toString("utf8");
    const parsed = JSON.parse(decoded);
    if (!Array.isArray(parsed)) {
      throw new Error("posts.json on GitHub must contain a JSON array.");
    }
    return { posts: parsed, sha: res.data.sha, source: "github" };
  }

  const raw = await fs.readFile(POSTS_FILE, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("posts.json must contain a JSON array of post objects.");
  }
  return { posts: parsed, sha: null, source: "local" };
}

async function savePosts(posts, sha, postedId) {
  const serialized = `${JSON.stringify(posts, null, 2)}\n`;

  if (GITHUB_TOKEN) {
    const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_POSTS_PATH}`;
    await axios.put(
      url,
      {
        message: `Mark post #${postedId} as posted`,
        content: Buffer.from(serialized, "utf8").toString("base64"),
        branch: GITHUB_BRANCH,
        sha,
      },
      {
        headers: githubHeaders(),
        timeout: 20000,
      }
    );
    return "github";
  }

  await fs.writeFile(POSTS_FILE, serialized, "utf8");
  return "local";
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
        shareCommentary: { text },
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
  const { posts, sha, source } = await loadPosts();
  const nextPost = posts.find((post) => post.posted === false);

  if (!nextPost) {
    return {
      ok: true,
      posted: false,
      source,
      message: "No unposted drafts remaining in posts.json.",
    };
  }

  const linkedInResponse = await publishToLinkedIn(nextPost.text);

  nextPost.posted = true;
  nextPost.postedAt = new Date().toISOString();
  const savedTo = await savePosts(posts, sha, nextPost.id);

  return {
    ok: true,
    posted: true,
    id: nextPost.id,
    postedAt: nextPost.postedAt,
    savedTo,
    remaining: posts.filter((p) => p.posted === false).length,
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
    res.json({
      ok: true,
      service: "LinkedIn Auto-Poster",
      persistence: GITHUB_TOKEN ? "github" : "local",
    });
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
    console.log(
      `LinkedIn Auto-Poster listening on port ${PORT} (persistence: ${
        GITHUB_TOKEN ? "github" : "local"
      })`
    );
  });
}
