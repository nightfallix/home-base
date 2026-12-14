# Home Base

Your private dashboard: today's tasks, chats with Claude Code, your agents, your projects and your connections. It runs only on your own PC.

> **Source available, not open source.** You're welcome to read the code here, but copying, modifying or redistributing it isn't allowed. See [LICENSE](LICENSE) and [Terms of Use](TERMS.md).

**Download:** get `HomeBase.exe` from the [latest release](../../releases/latest).

## Install (Windows)
1. Make sure **Claude Code** works: open a terminal, type `claude`, sign in, then type `/exit`.
2. Double-click **HomeBase.exe**. If Windows shows "Windows protected your PC", click **More info** and then **Run anyway**. This happens because the app isn't signed.

That's it. HomeBase.exe:
- Installs itself to `%LOCALAPPDATA%\HomeBase` and adds **HomeBase** to your Desktop and Start menu.
- Starts quietly when Windows starts.
- Opens Home Base in its own window. No browser address to type.
- Keeps your data in `%LOCALAPPDATA%\HomeBase\data`. The first time, it copies your data over from an old `Documents\HomeBase` copy.

Node.js isn't needed: it's built into the exe.

## Updates and versions
- Under **Settings > Versions**, put your GitHub repository (for example `nightfallix/home-base`).
- Home Base checks it every 6 hours, or when you click **Check for updates**.
- It downloads each new release by itself and asks you to restart.
- Your last 5 versions are kept. Click **Use this version** to go back to one.
- Each version lives in its own folder in `%LOCALAPPDATA%\HomeBase\app`. Your data is shared by all of them.

### Making a new version (once the code is on GitHub)
1. Change the number in `version.json`, for example `1.1.0`.
2. Commit, then make a tag with the same number and push it:
   ```
   git tag v1.1.0
   git push --tags
   ```
3. The GitHub Action builds `HomeBase.exe` and `homebase-app-1.1.0.zip` and publishes the release. Every Home Base pointed at the repo picks it up.

To build by hand instead, run `npm install` and then `npm run build`. The output goes to `dist/`.

> The repo should be **public** for updates to work without a password. Never commit the `data/` folder: it holds your personal tasks and chats, and `.gitignore` already leaves it out.

## Pages
- **Overview:** "Working right now" (live), today's tasks, a quick "ask" box, and your agents at a glance.
- **Chat:** chat with **Claude Code** or **ChatGPT Codex** (pick under *AI*). Code or Cowork style, attachments, search, copy, try again and edit.
- **Agents:** your agent team, plus a live list of which model (Opus, Sonnet, Haiku, Codex) is working on which project. It reads the logs Claude Code and Codex already keep on this PC (`~/.claude/projects`, `~/.codex/sessions`), so it also sees sessions started in a terminal or the desktop app's Code tab. It shows model, project, time and tool names only, never your messages. Regular claude.ai chats aren't stored on your PC, so they can't appear.
- **Projects:** edit `data/projects.json`. Add a `"folder"` path so "Work on it with Claude" opens in the right place.
- **Insights:** a chart of how much Claude worked each day, by model and by project, read from Claude Code's own logs.
- **Scheduled jobs** (on the Agents page): give an agent a job that runs by itself every day, weekday, week or hour.
- **Git** (on each project page): see what changed, view the differences, save (commit), pull and push.
- **Templates:** start a new project from a Roblox game, website or Discord bot starter.
- **Settings:** your name, light/dark theme, accent colour, and notifications (Windows pop-ups, in-app cards, phone alerts).
- **Connections:** Claude Code, ChatGPT Codex (signs in with your ChatGPT account, no API key), phone access and updates.

## Safety
- Home Base only listens on `localhost`, so nobody on the internet or your Wi-Fi can open it.
- It never sees your Claude password or login. Claude Code handles sign-in itself.
- Don't put it online (Vercel etc.). It controls Claude Code on your laptop, so it must stay local.

## Use it on your phone (private)
Home Base uses **Tailscale**, a free private network between your own devices. Nobody else can open it.
1. Install Tailscale on your PC (tailscale.com/download) and sign in.
2. Install the Tailscale app on your phone and sign in with the **same** account.
3. On the PC, double-click `turn-on-phone-access.bat`. The first time, it may ask you to turn on HTTPS for your network: click its link, turn it on, then run the file again.
4. It shows an address like `https://your-pc.your-tailnet.ts.net`. Open that on your phone and add it to your home screen.

Only devices signed in to **your own** Tailscale account get in. Someone you share the PC with on Tailscale, a tagged server, or the public internet (Tailscale Funnel) is refused. Never turn on Funnel for Home Base.
Your PC has to be on for this to work.

## Your Claude limit
The Overview shows how much of your plan's 5-hour and weekly limit you've used. Click **Turn on limit tracking** once. It adds a small status line to Claude Code that saves those numbers, and they update whenever you use Claude Code. "Exact usage" opens the official page on claude.ai.

## License
Copyright (c) 2026 nightfallix. All rights reserved. View-only: see [LICENSE](LICENSE) and [TERMS.md](TERMS.md).
