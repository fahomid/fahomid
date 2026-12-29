// Reads public profile numbers from GitHub's GraphQL API and writes stats.json.
// If anything looks wrong it exits with an error and leaves the old file in place,
// so the website never shows broken numbers.
import { readFile, rename, writeFile } from "node:fs/promises";

const API = process.env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql"; // Actions sets this itself
const OUT = "stats.json";
const ATTEMPTS = 3;
const TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;
const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS ?? 2_000);

const QUERY = `
  query ($login: String!) {
    user(login: $login) {
      contributionsCollection {
        restrictedContributionsCount
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount } }
        }
      }
      repositories(ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false) { totalCount }
    }
  }`;

class PermanentError extends Error {}

async function request(token, login) {
  const res = await fetch(API, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-stats" },
    body: JSON.stringify({ query: QUERY, variables: { login } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // A bad token or query will not fix itself, so only rate limits and server errors are retried.
  if (!res.ok) {
    const message = `GitHub answered ${res.status}`;
    throw res.status === 429 || res.status >= 500 ? new Error(message) : new PermanentError(message);
  }
  const body = await res.json();
  // GraphQL reports errors with status 200, so they need their own check.
  if (body.errors?.length) throw new PermanentError(body.errors.map((e) => e.message).join("; "));
  if (!body.data?.user) throw new PermanentError(`No GitHub user called "${login}"`);
  return body.data.user;
}

async function requestWithRetry(token, login) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request(token, login);
    } catch (err) {
      if (err instanceof PermanentError || attempt === ATTEMPTS) throw err;
      console.warn(`Attempt ${attempt} failed: ${err.message}. Trying again.`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
    }
  }
}

function toStats(login, user) {
  const { contributionCalendar: calendar } = user.contributionsCollection;
  const days = calendar.weeks.flatMap((week) => week.contributionDays);
  const year = days.slice(-365);
  // Only the first date is saved, so a missing day would shift every count after it.
  const isComplete = year.length === 365 && year.every((day, i) =>
    Number.isInteger(day.contributionCount) && Date.parse(day.date) === Date.parse(year[0].date) + i * DAY_MS);
  if (!Number.isInteger(calendar.totalContributions) || !isComplete) {
    throw new PermanentError("GitHub's answer is missing contribution data");
  }
  return {
    login,
    // GitHub's own total. Its calendar starts on a Sunday, so it can cover a few days more than 365.
    contributionsLastYear: calendar.totalContributions,
    last30Days: days.slice(-30).map((day) => ({ date: day.date, count: day.contributionCount })),
    // One count per day, oldest first, starting on "from".
    last365Days: { from: year[0].date, counts: year.map((day) => day.contributionCount) },
    publicRepos: user.repositories.totalCount,
  };
}

async function readPrevious() {
  try {
    return JSON.parse(await readFile(OUT, "utf8"));
  } catch {
    return null; // first run, or a damaged file that is about to be replaced
  }
}

async function main() {
  const { GITHUB_TOKEN: token, GITHUB_LOGIN: login } = process.env;
  if (!token || !login) throw new Error("GITHUB_TOKEN and GITHUB_LOGIN must be set");

  const user = await requestWithRetry(token, login);
  const stats = toStats(login, user);

  if (user.contributionsCollection.restrictedContributionsCount === 0) {
    console.log("Note: no private contributions counted. Turn them on in your GitHub profile if you want them included.");
  }

  // The time alone is not a change, otherwise every run would add a commit.
  const { updatedAt, ...previous } = (await readPrevious()) ?? {};
  if (JSON.stringify(previous) === JSON.stringify(stats)) {
    console.log("Numbers are the same, stats.json left as it is.");
    return;
  }

  // Write next to the file, then rename, so a crash can't leave half a file.
  await writeFile(`${OUT}.tmp`, JSON.stringify({ ...stats, updatedAt: new Date().toISOString() }, null, 2) + "\n");
  await rename(`${OUT}.tmp`, OUT);
  console.log(`Saved ${stats.contributionsLastYear} contributions.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
