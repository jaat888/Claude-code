# OpenCode Agent (Cloudflare Worker) - setup from a phone

1. GitHub: create a new **private** repo and upload every file in this folder.
2. Cloudflare dashboard > Storage & Databases > KV > Create namespace
   (any name). Copy its ID into `wrangler.toml` on GitHub.
3. Cloudflare > Workers & Pages > Create > Import a repository > pick the repo > Deploy.
4. Worker > Settings > Variables and Secrets, add as **Secret**:
   - `DASHBOARD_PASSWORD` - your dashboard password
   - `SESSION_SECRET` - long random text (40+ characters)
   - `RELAY_SHARED_SECRET` - same value as in the Hugging Face Space
   - `HF_SPACE_URL` - https://USERNAME-SPACENAME.hf.space
5. Open the Worker URL, sign in, go to **Settings**, enter API type, base URL,
   model name and API key, save, then press **Turn on**.

Press **Save and test model** in Settings. It selects **Native** tool calling when the
model API supports it, otherwise **Converter**, which describes the tools in the prompt.
The converter is less reliable than native tools, and replies arrive all at once.

The API key is stored in your KV namespace and is never sent to the Space.
You can instead add it as a `MODEL_API_KEY` secret and leave the field empty.

Preview links last 1 hour and open the folder of that file without sign-in. A link to a
file in the top folder covers the whole workspace, so share links with care.
