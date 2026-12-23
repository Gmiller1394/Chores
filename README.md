# Chore Champs

A family chore tracker. Kids check off chores and earn stars, parents approve them, and stars buy rewards. The parents have their own shared list.

The page (`index.html`) is hosted free on GitHub Pages. Logins and data live on a free Cloudflare server (`worker/`). It's the same setup as Employee Appreciation Zone.

## Put it online (one time)

You need Node.js 22.19 or newer, and the Cloudflare account you already use.

1. **Start the server.** In PowerShell:
   ```
   cd D:\scm\Chores\worker
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   It prints the server's address. It should be `https://chore-champs.gmiller1394.workers.dev`. If it's different, change it in `index.html` in two places: `SERVER_URL`, and the `Content-Security-Policy` line near the top.
2. **Set the admin passcode.** Use a long phrase nobody could guess. You type it when asked, and it's stored only on Cloudflare:
   ```
   npx wrangler secret put ADMIN_PASSCODE
   ```
3. **Publish the page.**
   ```
   cd D:\scm\Chores
   git add -A
   git commit -m "Chore Champs"
   git push
   ```
   Then on GitHub, open the repo's **Settings → Pages**, choose **Deploy from a branch**, **main**, **/ (root)**, and save. GitHub's free plan only does this for public repos. That's fine here: the repo holds no names, PINs or family data.
4. **Set up the family.** Open https://gmiller1394.github.io/Chores/ and log in as `admin` with your passcode. Add everyone with a name and PIN, then tap **Start with sample chores**.
5. **Put it on everyone's phone.** Open the page, then Share → **Add to Home Screen**. On a computer, open the same address: wide windows get a desktop layout by themselves.

After that, log in with your own name. You only need `admin` if a parent forgets their PIN.

## How it works

- **Kids** see their own chores, their money and taxes, the family's week, and the rewards shop.
- **Parents** can do everything: add and change chores (tap a name, then **Change this chore**), approve, hand chores to each other (tap the initial), set rewards, give bonus stars, and manage people and PINs (tap your own initial at the top).
- **Stars count once a parent approves.** Tap **to approve** on the Week screen. To skip that step, tap your initial and turn it off under Settings.
- **Pay:** each kids' chore can pay real dollars as well as stars. Set prices on **Money → Set pay**. Until you do, chores only earn stars.
- **Payday:** tap **Run payday** on Money, weekly or whenever you like. Every approved chore goes on a pay stub: pay before taxes, each tax, and take-home. Take-home goes in the kid's bank. When you hand over real cash, record it with **Cash in or out**.
- **Taxes:** they start as income tax 10%, Social Security 6.2% and Medicare 1.45%. Change, add or remove them on Money. The money goes into the family tax fund, which you spend on something everyone shares.
- **Saving goals:** each kid can pick something to save for.
- **All chores:** parents can tap **See all chores** on Today, Week or Parents. It lists every chore, when it's next due, and lets you change it. The daily screens only show chores due that day.
- **Details:** tap a chore for its steps and pay. Tap a day on the Week screen to see what was done or missed, for kids and parents.
- **Rewards:** asking takes the stars right away. If a parent says no, they come back.
- **Kids can see the parents' list** but can't change it. Turn that off under Settings if you plan surprises there.
- **New day:** chores reset at midnight Eastern. A "just once" chore stays until it's done.
- **Wrong PINs:** after 5 misses that name is paused for 5 minutes, and longer each time after that.

## Try it on your PC first

This uses test data only. Once, in `worker`, run `npm install` and make a test passcode:

```
Set-Content .dev.vars "ADMIN_PASSCODE=test" -Encoding ascii
```

| Window | Folder | Command |
|---|---|---|
| 1. Test server | `worker` | `npx wrangler dev` |
| 2. The page | `D:\scm\Chores` | `npx http-server -p 8080 -c-1` |

Open http://localhost:8080 and log in as `admin` with passcode `test`. Delete `worker\.wrangler` to start over.

## Change it later

If anything in `worker` changed, run `npx wrangler deploy` there first. Then commit and push to update the page. Everyone's names, PINs, chores and stars stay.
