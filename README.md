# Ezekia Sector Backfill

A browser app that backfills sector coding in Ezekia:

- **Companies:** Claude researches the missing **Primary Sector**, **Subsector** and **Relationship Type**. You review the proposals, then sync them.
- **People:** each person gets three tags (**relationship type + Primary Sector + Subsector**), derived by rule from their company. You review them, then sync in bulk.

It is static HTML/JS with no build step and no backend, so GitHub Pages can host it for free. All state (queues, reviews, sync status) is saved in your browser's IndexedDB. You can close the tab and pick up later.

## How it works

1. **Setup.** Paste your Ezekia API token and Anthropic API key, then click **Connect & load schema**. The app reads the company custom fields and dropdown values, plus the person tags, straight from Ezekia. Check the field mapping, then click **Load companies & people**.
2. **Companies.** The queue holds companies missing any of the three fields.
   - Companies with linked people or projects are included by default and sorted to the top. Companies with nothing attached are hidden; a checkbox includes them.
   - **Research pending with Claude** proposes values from the existing dropdown values only. Anything not in the dropdown is dropped and flagged.
   - Review each row: edit the dropdowns, then approve (✓), reject (✕) or re-research (↻). You can also use **Approve all high-confidence**.
   - **Sync approved to Ezekia** writes only fields that are empty. Existing values are never overwritten.
3. **People.** Rules from Mark Sherman's brief (18 Nov 2026):
   - **Candidate on an assignment:** `Candidate` + the client company's sector and subsector.
   - **Current employer is an Investor:** `Investor` + `Financial Services` + `FINS – Private Equity`.
   - **Current employer is a Portfolio Company:** `Portfolio Company` + the employer's sector and subsector.
   - **Any other employer:** `Private Company` + the employer's sector and subsector.
   - Only missing tags are added. Advisor and Internal Talent are never assigned.
   - People whose company is not coded yet are marked **blocked**. Sync the companies, then click **Rebuild people queue**.
   - **Sync approved to Ezekia** groups people with the same tags into bulk `POST /people/tags` calls of 50 people each.
4. **Export CSV** on either tab gives an audit file of the current and proposed values.

## Deploy on GitHub Pages (free)

1. Create a GitHub repo and upload `index.html`, `app.js`, `styles.css` and this README. On free GitHub plans, Pages only works for **public** repos; that is fine here because the code contains no keys or client data.
2. In the repo, go to **Settings → Pages → Build and deployment → Source: Deploy from a branch**. Choose `main`, folder `/ (root)`, and save.
3. The app is published at `https://<org-or-user>.github.io/<repo>/` within a minute or two.

> GitHub Pages sites are publicly reachable even when the repo is private (unless you are on GitHub Enterprise Cloud with private Pages). That is acceptable here because the page contains **no keys and no data**: keys are entered at runtime, and records live only in the browser of the person using it.

## If Ezekia blocks browser calls (CORS)

If **Connect** fails with a "network/CORS error", Ezekia is not accepting requests from a web page. Fix it with the free Cloudflare Worker in `worker/worker.js`:

1. Sign up at cloudflare.com (free plan). Go to **Workers & Pages → Create → Worker**, paste `worker/worker.js` and deploy.
2. In the Worker, open **Settings → Variables**, add `ALLOWED_ORIGINS` = `https://<org-or-user>.github.io`, and deploy again.
3. In the app, open **Setup → Advanced** and set **Proxy URL** to the Worker URL (e.g. `https://ezekia-proxy.<you>.workers.dev`).

The Worker only forwards requests to `https://ezekia.com/api`. It stores nothing and refuses calls from other sites.

Claude calls go directly from the browser to Anthropic, which supports this.

## Keys and data

- Keys are kept in memory by default. Tick **Remember keys on this device** to store them in this browser's localStorage; untick it to remove them.
- Use an Anthropic key with a spend limit set in the Anthropic Console. The header bar shows tokens used and web searches.
- **Clear local data** wipes the browser copy of the queues. It does not touch Ezekia.

## Notes

- Ezekia API calls used:
  - `GET /custom-fields/companies/`, `GET /statuses/person`
  - `GET /v4/companies`, `GET /v4/people` (paged, 100 per page)
  - `PUT /companies/{id}/additional-info`, `POST /people/tags`
- Requests retry with backoff on HTTP 429 and 5xx.
- If a custom-field write returns 400/422, the app retries once with the alternative body `{modelId, customValues:[{fieldId, value}]}`.
- Test on a handful of records first: filter the table, approve a few, sync, and check them in Ezekia.
