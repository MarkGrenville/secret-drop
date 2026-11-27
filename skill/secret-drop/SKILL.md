---
name: secret-drop
description: Get a secret (API key, password, token, pre-shared key, one-time PIN or 2FA code) from the user into a .env file, a config file or a command without it passing through the chat, using the secret-drop MCP and its local paste page. Use whenever a task needs a credential only the user can supply, or they say "secret drop", "I'll paste the key", "add my API key to the .env", "I'll give you the password" or "I've got the OTP". Never ask them to paste or type a secret into the chat.
---

# Secret drop

The user gives you secrets through a local page, never in the chat. You say where the secret goes, they paste it there, and you're told it's done, never what it is. The `secret-drop` MCP's own instructions have the details; this is the routine.

## Steps

1. **Work out exactly where it goes** before asking:
   - An env var in a dotenv file: destination `env`, absolute `path`, `key`.
   - A value inside a config file: write a placeholder into the file first (e.g. `__STRIPE_KEY__`), then destination `file` with `placeholder`.
   - A whole file (a PEM key, a service-account JSON): destination `file` without a placeholder. Use `overwrite: true` only when replacing a file on purpose.
   - A CLI that stores it (GitHub, Firebase, Cloudflare…): destination `command` with `cwd`. It gets the secret on stdin by default (`gh secret set NAME`, `firebase functions:secrets:set NAME --data-file=-`, `npx wrangler secret put NAME`), or use `pass_as: "env"` and reference `$SECRET_VALUE`. Never put the secret itself in the command.
2. **Check the file will be git-ignored** before asking (look at .gitignore). Add it if it isn't.
3. **Call `request_secret`** with a short `reason` the user will recognise and a `label` saying what to paste, e.g. "Stripe secret key (sk_test_…)" or "6-digit code from the SMS". Tell the user in one line that the page is waiting for them.
4. **"waiting"**: call `wait_for_secret` with the request_id, or carry on with other work and check back. Don't ask for the value in the chat meanwhile. If the result includes a link (no browser could be opened), give the user that link.
5. **"delivered"**: carry on. If you need to confirm, use `check_secret`. Never read, cat, grep, print, log or commit the file or the value. If the result warns the file isn't git-ignored, add it to .gitignore.
6. **"declined"**: ask the user how they'd like to go on. **"failed"**: fix the cause (placeholder missing, file already exists, the command's error in its redacted output) and ask again. **"expired"**: ask again if it's still needed.

Several secrets: send one request each. They stack up as cards on the same page, so send them all, then wait.

## If the secret-drop tools aren't there

Don't fall back to the chat. Tell the user the `secret-drop` MCP isn't connected in this agent and point them to https://github.com/MarkGrenville/secret-drop#install, then start a new session.
