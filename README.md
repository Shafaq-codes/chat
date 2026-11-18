# ⚡ PulseChat — Instant Guest Real-Time Chat

A modern real-time chat application where users can chat online instantly by creating temporary guest accounts. Users can search for each other by username, share text messages and rich clickable web links, view live online status, and generate 1-click direct invite links.

---

## ✨ Features

- **Instant Guest Onboarding:** Pick any unique username (or hit "Random") and pick an avatar color accent. Zero passwords, zero emails, zero sign-up friction.
- **Search & Connect:**
  - Real-time instant search bar with live dropdown suggestions.
  - Active guest directory showing who is currently online with live indicator badges.
- **Direct 1-on-1 Real-time Messaging:** Powered by WebSocket (`Socket.io`) for ultra-low latency message delivery.
- **Link Sharing with Rich Previews:**
  - Automatically identifies URLs in messages (`http://`, `https://`, `www.`).
  - Converts links into clean clickable anchors and extracts rich link cards with domain tags, title preview, and 1-click **"Copy Link"** & **"Open"** buttons.
- **1-Click Direct Invite Links:**
  - Users can click **"Share Invite Link"** to copy a link like `http://localhost:3000/?chatWith=your_username`.
  - When your friend opens the link and picks a guest username, it opens direct chat with you immediately!
- **Typing Indicator & Read Receipts:** Live "User is typing..." indicator and delivery/read checkmarks (`✓` / `✓✓`).
- **Sound Effects:** Built-in synthesized chimes using Web Audio API (no external MP3 files needed, togglable on/off).
- **Dark Glassmorphic UI:** Built with sleek slate/zinc `#090D16` tones, translucent glass cards, vibrant indigo & cyan glow accents, and Google's **Plus Jakarta Sans** & **Outfit** fonts.
- **Fully Responsive:** Smooth split-pane layout on desktop and fluid mobile view with back navigation.

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Start the Server
```bash
npm start
```
*(Or use `npm run dev` for auto-reloading during development).*

### 3. Open in Browser
Visit [http://localhost:3000](http://localhost:3000).

---

## 🧪 Testing with 2 Users Locally

1. Open **Tab 1** in your normal browser:
   - Enter guest username: `user_one`
   - Click **Start Chatting**
2. Open **Tab 2** in an **Incognito / Private Window** (or a different browser):
   - Enter guest username: `user_two`
   - Click **Start Chatting**
3. In **Tab 1**, type `user_two` in the search bar (or switch to the "Online" tab):
   - Click on `@user_two` to open the conversation.
4. Send messages and links (e.g. `https://github.com`, `Check out https://google.com!`) and see instant delivery, sound chimes, and rich preview cards!
