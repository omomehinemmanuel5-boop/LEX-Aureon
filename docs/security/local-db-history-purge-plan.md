# `local.db` history purge plan

**Status: plan only. Do not rewrite history, force-push, run `git-filter-repo` / BFG, or contact GitHub Support until the repository owner explicitly approves.**

This document is the owner-operated procedure for removing a historical SQLite/libSQL blob from `omomehinemmanuel5-boop/LEX-Aureon`. It contains commands that report object IDs, sizes, commit hashes, and counts. It does **not** contain, and operators must never print, log, paste, or ticket, the contents of the historical blob.

Privacy rule for every step below: refer to the exposed value only as **one personal email address in the `leads` table**. Do not run `sqlite3 … SELECT`, `strings`, `git show` of the blob, `git cat-file -p` of the blob, or any download of the old file into a terminal, CI log, issue, PR, or support ticket.

## Why this exists

`local.db` was committed as a SQLite/libSQL database and later overwritten in the tree with a short text note. Overwriting the working-tree file did **not** remove the original blob from git history. Anyone who can read this public repository can still fetch that blob by commit SHA.

Facts recorded on 2026-12-30 (re-measure immediately before any approved purge; counts drift as branches and PRs change):

| Item | Value |
|---|---|
| Repository | `https://github.com/omomehinemmanuel5-boop/LEX-Aureon` (public) |
| Default branch | `main` |
| Sensitive blob | `ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd` (65,536 bytes) |
| Path of that blob | `local.db` only (no rename/copy to another path found) |
| Introduced | `1c1e979f5028aae0004efe3e2d37036850127c2f` (2026-06-12) |
| Replaced in tree by text note | `396d11b6593f353efd40cfa73649b388c0cfef3f` (2026-08-26) |
| Current tree blob (text note, not the database) | `4d0b526b9f2d4593eed18b2fd56f072302adceeb` (915 bytes) |
| Remote heads | 36 |
| Tags | 0 |
| `refs/pull/*/head` | 345 |
| Open PRs | 5 drafts: #241, #242, #344, #345, #347 |
| Forks | 0 |
| Production database | Turso (`TURSO_DATABASE_URL`); runtime does not read repo `local.db` |

The current tree no longer needs `local.db`. Application, tests, scripts, and CI use Turso or isolated temporary libSQL files. Untracking the path (this change) stops new clones from receiving the note file; it does **not** purge history.

The previous tree note is preserved here so the operational context is not lost:

- The committed database contained sessions, audit, run stats, leads, memory, and embedding-cache tables and should never have been tracked.
- `.gitignore` already excluded `*.db`, but ignore rules do not untrack a path that is already in the index.
- Clearing the file on 2026-08-26 removed the database bytes from the current tree only. Prior commits still held the original blob. A GitHub sensitive-data removal is still required for a full purge.

## Approval gate

Stop here unless the owner has approved **all** of the following in writing:

1. History rewrite of this repository.
2. Force-push of every branch (and tags, if any exist by then).
3. Temporary relaxation of any branch protection that blocks force-push.
4. Disruption of open pull requests and rewritten SHAs.
5. A GitHub Support request to purge cached views, `refs/pull/*`, and unreachable objects.
6. Whether to notify the person whose email address is in the historical `leads` table (owner decision; see below).

Until that approval, the only allowed repository change is keeping `local.db` untracked and ignored.

## 1. Verify the exposure (counts and IDs only)

Run these from a clone. They must not print blob bytes or query the historical database.

```bash
REPO=omomehinemmanuel5-boop/LEX-Aureon
SENSITIVE_BLOB=ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd
INTRO_COMMIT=1c1e979f5028aae0004efe3e2d37036850127c2f

# Object type and size only — never `git cat-file -p` / `git show` this blob
git cat-file -t "$SENSITIVE_BLOB"
git cat-file -s "$SENSITIVE_BLOB"

# Path(s) associated with the blob (IDs and path names only)
git rev-list --all --objects | awk -v b="$SENSITIVE_BLOB" '$1==b {print}'

# Commits that touch the path, and commits that contain the blob
git log --all --oneline -- local.db
git log --all --find-object="$SENSITIVE_BLOB" --oneline

# Is the blob reachable from main?
git rev-list --objects origin/main | awk -v b="$SENSITIVE_BLOB" '$1==b {print "reachable-from-main"}'

# Current tree file: size and blob id only
git rev-parse origin/main:local.db
git cat-file -s "$(git rev-parse origin/main:local.db)"

# Ref inventory
git ls-remote --heads origin | wc -l
git ls-remote --tags origin | wc -l
git ls-remote origin 'refs/pull/*/head' | wc -l
git ls-remote origin 'refs/pull/*/merge' | wc -l

# Fork count
gh api "repos/${REPO}" --jq '{forks_count,visibility,default_branch}'

# Public downloadability of the old commit path: HTTP status and length only.
# Do not curl without -I / --head, and do not save the response body.
curl -sI "https://raw.githubusercontent.com/${REPO}/${INTRO_COMMIT}/local.db" \
  | awk 'BEGIN{IGNORECASE=1} /^HTTP\// || /^content-length:/ || /^content-type:/'
```

Expected pre-purge signals: the sensitive blob exists, size 65536, path `local.db`, reachable from `main`, and the raw URL for the introducing commit returns HTTP 200 with `content-length: 65536`. If any command would print file contents, do not run it.

## 2. Full backup first

Do this on a trusted machine, before any rewrite. The backup still contains the sensitive blob; store it as confidential material.

```bash
BACKUP_ROOT="${HOME}/lex-aureon-pre-purge-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_ROOT"
chmod 700 "$BACKUP_ROOT"

# Mirror clone: all branches, tags, and notes. Also fetch PR heads for a complete archive.
git clone --mirror "https://github.com/omomehinemmanuel5-boop/LEX-Aureon.git" \
  "$BACKUP_ROOT/LEX-Aureon.git"
git -C "$BACKUP_ROOT/LEX-Aureon.git" fetch origin '+refs/pull/*/head:refs/pull/*/head'
git -C "$BACKUP_ROOT/LEX-Aureon.git" fetch origin '+refs/pull/*/merge:refs/pull/*/merge'

# Record ref tips (hashes only)
git -C "$BACKUP_ROOT/LEX-Aureon.git" for-each-ref \
  --format='%(objectname) %(refname)' > "$BACKUP_ROOT/refs-before.txt"

# Archive the mirror
tar -C "$BACKUP_ROOT" -czf "$BACKUP_ROOT/LEX-Aureon-mirror.tgz" LEX-Aureon.git refs-before.txt

# Optional second copy: GitHub bundle of the default branch plus all heads
git -C "$BACKUP_ROOT/LEX-Aureon.git" bundle create \
  "$BACKUP_ROOT/LEX-Aureon-heads.bundle" --branches --tags
```

Store the backup offline or in encrypted storage the owner controls (for example an encrypted disk image). Do not upload the backup to the public repository, a public gist, CI artifacts, Vercel, or an unencrypted shared drive. Keep it until GitHub Support confirms the purge and the owner decides the backup is no longer needed; then destroy it securely. Restrict filesystem permissions (`chmod 700` / `600`).

Also export, as text lists of numbers and SHAs only:

```bash
gh pr list --repo omomehinemmanuel5-boop/LEX-Aureon --state all --limit 400 \
  --json number,state,isDraft,headRefName,baseRefName,title \
  > "$BACKUP_ROOT/prs-before.json"
gh api "repos/omomehinemmanuel5-boop/LEX-Aureon/branches" --paginate \
  --jq '.[].name' > "$BACKUP_ROOT/branches-before.txt"
```

## 3. Rewrite history with git-filter-repo

Use a **fresh mirror clone** that is not the backup. Install `git-filter-repo` **2.47 or newer** so `--sensitive-data-removal` is available ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)).

Preferred command: delete `local.db` from **all** history. That removes both the sensitive database blob and the later 915-byte note blob. The note’s useful content already lives in this document.

```bash
WORK="${HOME}/lex-aureon-filter-work"
rm -rf "$WORK"
git clone --mirror "https://github.com/omomehinemmanuel5-boop/LEX-Aureon.git" \
  "$WORK/LEX-Aureon.git"
cd "$WORK/LEX-Aureon.git"

# Include PR refs in the local rewrite analysis. GitHub will still reject
# pushing refs/pull/*; Support must purge those later.
git fetch origin '+refs/pull/*/head:refs/pull/*/head'
git fetch origin '+refs/pull/*/merge:refs/pull/*/merge'

git filter-repo --sensitive-data-removal --invert-paths --path local.db
```

Belt-and-suspenders alternative if a later scan finds the same bytes under another path (none found on 2026-12-30):

```bash
printf '%s\n' 'ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd' > "$WORK/sensitive-blobs.txt"
git filter-repo --sensitive-data-removal --strip-blobs-with-ids "$WORK/sensitive-blobs.txt"
```

`--path local.db --invert-paths` is the primary command for this repo because the blob has only ever lived at `local.db`. If both are used, run path removal first on a fresh clone, then re-check whether blob `ac1b7ab6…` still exists.

`git-filter-repo` rewrites every local branch and tag by default. This repository currently has **no tags**; re-list tags immediately before the rewrite and include them in the force-push if any exist.

After the rewrite, still without dumping contents:

```bash
# Sensitive blob must be gone
git cat-file -t ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd && echo 'STILL PRESENT' || echo 'blob absent'

# Path must be absent from every rewritten commit
git log --all --oneline -- local.db

# Record filter-repo reports (IDs and counts only)
# NOTE: First Changed Commit(s)
# refs/pull/*/head lines in .git/filter-repo/changed-refs  (mirror: filter-repo/changed-refs)
ls filter-repo 2>/dev/null || ls .git/filter-repo
grep -c '^refs/pull/.*/head$' filter-repo/changed-refs
```

Save the **First Changed Commit(s)** and the affected PR count. GitHub Support asks for both. If LFS orphan output appears, keep that filename for the ticket (this repo is not expected to use LFS for `local.db`).

If the rewrite looks wrong, delete the work clone and start over from the untouched backup. After a force-push, the rewrite is effectively irreversible on GitHub.

## 4. Force-push every branch (owner only, after approval)

Coordinate a freeze: no merges, no new commits, no agent pushes until the rewrite is published.

1. Temporarily allow force-push on `main` and any other protected branches.
2. From the rewritten **mirror**, push all heads and tags. `--mirror` implies force.

```bash
cd "$WORK/LEX-Aureon.git"
git remote add origin https://github.com/omomehinemmanuel5-boop/LEX-Aureon.git 2>/dev/null || true

# Preferred: update every branch and tag. Expect failures for refs/pull/* (read-only).
git push --force --mirror origin
```

If a full mirror push is too broad, push each head explicitly after listing them from the rewritten clone:

```bash
git for-each-ref --format='%(refname)' refs/heads | while read ref; do
  git push --force origin "$ref:$ref"
done
git push --force --tags origin
```

Retry until the only rejected refs are `refs/pull/*`. Any other rejection is usually branch protection.

Do **not** `git pull` from an old clone and push. That recontaminates the remote.

After a successful push, restore branch protection.

There are no tags today; if tags are added before the purge, they must be rewritten and force-pushed too. Signed tags/commits will lose signatures.

## 5. Open pull requests

GitHub does not allow the owner to force-push `refs/pull/*/head` or `refs/pull/*/merge`. After the branch rewrite:

- Open PRs keep their numbers and conversation, but the stored PR head SHAs still point at **old** commits until the head **branch** is updated.
- Diffs, review comments on old lines, and “Files changed” can look rewritten, empty, or stale.
- Closed PR diffs that depended on pre-rewrite commits may stop rendering after Support removes those refs.

As of 2026-12-30 the open PRs are all drafts targeting `main`:

| PR | Head branch |
|---|---|
| #241 | `fix/adaptive-basin-alignment` |
| #242 | `research/aureonics-task-switching-stability` |
| #344 | `feat/crs-action-measurement-runtime-v1` |
| #345 | `feat/crs-measurement-evidence-producers-v1` |
| #347 | `feat/crs-action-plan-manifest-store-main` |

Re-list open PRs immediately before the purge; handle any new ones the same way.

GitHub’s guidance is to merge or close open PRs before a sensitive-data rewrite. If the owner wants to keep these drafts:

1. Rewrite history so each head branch is rewritten along with `main`.
2. Force-push each rewritten head branch (step 4). Pushing the branch updates the PR’s visible head; it does **not** delete the old `refs/pull/N/head` object.
3. If a PR still shows the old history, close it and open a replacement draft from the rewritten branch onto rewritten `main`.
4. Recreate or rebase; do **not** merge an old local branch into rewritten `main` (that can reintroduce the old commits).
5. Expect review comments attached to old diffs to be unreliable; re-review on the new SHAs.

Any other open PR discovered later follows the same recreate-or-rebase rule.

## 6. Forks and existing clones

Forks on 2026-12-30: **0**. Re-check `forks_count` before the purge. If a fork appears, GitHub cannot purge it; the fork owner must rewrite or delete the fork. The introducing commit remains reachable on any fork that still has it.

Every existing clone, worktree, cloud-agent checkout, and CI cache that fetched the old objects still contains blob `ac1b7ab6…`. After the force-push:

- Discard old clones and re-clone.
- Do not merge old history into the rewritten repository.
- Cloud agents and local machines that keep a pre-purge checkout must be reset or replaced.

The owner cannot wipe other people’s clones.

## 7. Vercel and CI implications

- Push to `main` auto-deploys Vercel. After the force-push, Vercel will build the **new** `main` SHA. Confirm the production deployment is the rewritten tip, not a cached old SHA.
- Preview deployments and GitHub Actions runs remain associated with **old** SHAs. Those SHAs may stay fetchable until Support GC. Do not treat an old preview URL as proof the blob is gone.
- Required checks must re-run on rewritten SHAs. Old check-runs stay attached to unreachable commits.
- Actions artifacts named with `${{ github.sha }}` (for example `security-invariant-results-<sha>`) still sit in GitHub’s artifact store for their retention window. They are not expected to contain `local.db`, but review artifact lists if a workflow ever uploaded the workspace wholesale.
- Commit-SHA pins in docs, badges, or runbooks will dangle; update them after the rewrite.
- Vercel/GitHub integration uses branch names, so deploys continue once `main` moves; anything that stored a specific commit SHA must be updated.
- Runtime app data stays in Turso. This purge does not change production tables.

## 8. GitHub Support request

After the force-push, old commits remain reachable by SHA, through cached commit/raw views, and through `refs/pull/*`. Open a ticket at [https://support.github.com/contact](https://support.github.com/contact) (sensitive-data / repository removal). Do **not** paste the email address, database rows, or blob contents.

Ready-to-send template (fill in the rewrite outputs; keep the personal data out):

```text
Subject: Please purge cached views and PR refs after sensitive-data history rewrite

Repository: omomehinemmanuel5-boop/LEX-Aureon
URL: https://github.com/omomehinemmanuel5-boop/LEX-Aureon
Visibility: public

I rewrote this repository with git-filter-repo to remove a committed local
SQLite/libSQL database file that contained personal data (one personal email
address in a leads table). I have force-pushed the rewritten branches.
The path and blob are no longer reachable from branches, but the old objects
remain reachable by commit SHA, cached views, and pull-request refs.

Please:
- dereference or otherwise purge affected pull-request refs (refs/pull/*)
- garbage-collect unreachable objects
- purge cached views, including commit pages, compare pages, raw blob URLs,
  and API lookups by the old SHAs

Path removed: local.db
Sensitive blob id: ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd
Introducing commit (pre-rewrite): 1c1e979f5028aae0004efe3e2d37036850127c2f
Commit that replaced the file in-tree (pre-rewrite): 396d11b6593f353efd40cfa73649b388c0cfef3f
First Changed Commit(s) reported by git-filter-repo: <paste from rewrite output>
Affected pull request count (refs/pull/*/head in filter-repo changed-refs): <N>
Open PRs at rewrite time: <list numbers>
Forks: <count at rewrite time>
Force-pushed on: <UTC date>

The sensitive value cannot be rotated the way a credential can; it is personal
data. I am not including the personal data itself in this ticket.

Thank you.
```

Support may keep PR conversations while making old diffs unavailable, or delete PRs. Review PR bodies and comments separately in case anyone quoted personal data.

## 9. Post-purge verification

Again: status, counts, and IDs only. Do not download the old raw file body.

```bash
REPO=omomehinemmanuel5-boop/LEX-Aureon
SENSITIVE_BLOB=ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd
OLD_INTRO=1c1e979f5028aae0004efe3e2d37036850127c2f

# Fresh clone of rewritten remote
git clone "https://github.com/${REPO}.git" /tmp/lex-aureon-post-purge
cd /tmp/lex-aureon-post-purge

git cat-file -t "$SENSITIVE_BLOB" && echo 'FAIL: blob still present' || echo 'OK: blob absent'
git log --all --oneline -- local.db
git ls-files -- local.db   # must print nothing
test ! -f local.db || echo 'working tree has untracked local.db (ok if local leftover)'

# Old introducing commit should disappear from the fresh clone
git cat-file -t "$OLD_INTRO" && echo 'old commit still fetched' || echo 'old commit not in clone'

# Public raw URL for the OLD commit: expect 404 after Support GC.
# Use HEAD only.
curl -sI "https://raw.githubusercontent.com/${REPO}/${OLD_INTRO}/local.db" \
  | awk 'BEGIN{IGNORECASE=1} /^HTTP\//'

# PR refs: owner cannot delete these; after Support, old PR head SHAs
# should no longer resolve to the sensitive blob.
gh api "repos/${REPO}" --jq .forks_count
```

Also confirm:

- `main` on GitHub matches the rewritten tip.
- CI is green on the new `main` SHA.
- Vercel production deployment is the new `main` SHA.
- Open PRs either show rewritten heads or have been recreated.
- No remaining branch tip still contains blob `ac1b7ab6…` (`git rev-list --objects <branch> | awk` as in section 1).

If the raw URL still returns HTTP 200, Support GC is not finished.

## 10. Whether to notify the person

This is an **owner decision**. The historical `leads` table contained one personal email address. The owner should decide whether to inform that person, taking into account applicable privacy law, how the address was collected, and whether the exposure is ongoing. This plan does not identify the person and does not send notice.

## What this pull request does and does not do

Does:

- Stop tracking `local.db`.
- Ignore local SQLite/libSQL database files and sidecars.
- Preserve the operational note in this document.
- Give the owner an exact purge procedure.

Does **not**:

- Rewrite git history.
- Force-push any branch.
- Run `git-filter-repo` or BFG.
- Remove the blob from GitHub caches, old commits, or `refs/pull/*`.

Until the owner approves and completes the steps above, blob `ac1b7ab68445a1f5da056d6e61fb5e21d78c8afd` remains reachable from public history.
