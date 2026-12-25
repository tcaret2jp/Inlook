# Inlook

A self-hosted mail client that shows Gmail and Microsoft 365 (Outlook) mail in one place. It runs on a small machine at home, such as a Raspberry Pi, and only people on your [Tailscale](https://tailscale.com) network can open it.

- **One inbox** for Gmail (Gmail API) and Microsoft 365 (Microsoft Graph)
- **Folders and tags**, kept in step with the mail services
- **Writes like you**: drafts are based on mail you sent before, first to the same person
- **Everything through an API and MCP**, so an AI can search, sort, tag and draft. Sending waits for your approval unless you turn that off.

## How folders and tags are kept

| | Folder (one per message) | Tag (many per message) |
| --- | --- | --- |
| Gmail | a label below `Folders/` | any other label |
| Microsoft 365 | a mail folder | a category |

## Install

Needs Node.js 20 or newer, Tailscale with HTTPS certificates, and, for the writing help, the `claude` command signed in.

```bash
npm ci && npm run build
npm run setup -- your-tailscale-login
```

`setup` writes `~/.config/inlook/config.json`, publishes the app on your tailnet at port 8443, and starts it as a systemd user service. Then open the address it prints and add your accounts in the settings.

### Gmail

In the [Google Cloud console](https://console.cloud.google.com/), enable the Gmail API, set up the OAuth consent screen, and create an OAuth client of type *Web application* with the redirect address shown in the settings. Set the app's publishing status to *In production*: in *Testing*, Google ends the sign-in after 7 days. Google shows a warning about an unverified app, which is expected for an app of your own.

### Microsoft 365

In [Microsoft Entra](https://entra.microsoft.com/), register an application. Under *Authentication*, add the platform *Mobile and desktop applications* with the redirect address shown in the settings; no secret is needed then. Permissions (delegated): `User.Read`, `Mail.ReadWrite`, `Mail.Send`. A school or company may require its administrator to approve the app.

Exchange Online no longer accepts a password for IMAP and POP, so OAuth is the only way in.

## API and MCP

- `GET /v1/actions` lists every action and its input. `POST /v1/actions/<name>` runs one.
- MCP (Streamable HTTP) is at `/mcp`:

```bash
claude mcp add --transport http --scope user inlook https://<your-machine>.<tailnet>.ts.net:8443/mcp
```

## Security

- The server listens on 127.0.0.1. `tailscale serve` adds the visitor's login, and only listed logins get in. Requests from other websites are refused.
- On Linux the server also checks that a connection comes from root, as tailscaled does, so other programs on the machine cannot claim to be you by calling the port directly.
- Any program on one of your own Tailscale devices acts as you. Approval before sending protects against an AI's mistakes; a program that pretends to be the app's page can get around it.
- Mail and tokens are stored unencrypted in `~/.local/state/inlook`, readable by your user only.
- HTML mail is shown in a frame without scripts. Remote images are off until you ask for them.
- Text generation sends the conversation and samples of your sent mail to Anthropic through the `claude` command, which runs without tools.

## Limits

- The first sync reads 180 days of mail and two years of sent mail (`historyDays`, `sentHistoryDays`).
- Drafts are kept in Inlook, not in Gmail or Outlook. Messages can be moved to the trash but not deleted for good.
- Outgoing mail to Microsoft 365 is limited to about 2 MB of attachments.

## Develop

`npm run demo` starts the app at http://127.0.0.1:8791 with made-up mail. `npm test` runs the tests.
