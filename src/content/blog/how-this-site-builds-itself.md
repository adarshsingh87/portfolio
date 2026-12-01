---
title: 'This site is supposed to rebuild itself every Monday'
description: 'I write one Markdown file and build scripts derive the rest. A weekly Action redeploys it all. For seven weeks it failed, and nobody noticed.'
date: 2026-12-01
tags: [tooling, typescript, cloudflare]
---

A post on this site needs more than a page. It needs a share image, so the link has a picture when someone posts it. It needs a sitemap entry with the right date, an item in the RSS feed, a line in `llms.txt` for the language models that read the site, and a spot on the homepage. That's five places to update by hand, and I'd forget at least one every time.

I've written before about [configuration nobody tests](/blog/configuration-is-code-nobody-tests), and the short version applies here. Anything a person keeps in sync by hand drifts. So I don't keep any of it in sync. I write one Markdown file, and the build derives everything else from it. Once a week, a GitHub Action is supposed to rebuild and redeploy the whole site without me. I'll get to how that has gone.

## One file in, everything else out

The whole pipeline is one line in `package.json`:

```json
"build": "node scripts/generate-seo.mjs && node scripts/generate-og.mjs && node scripts/generate-blog-previews.mjs && vite build"
```

Three plain Node scripts run before Vite does anything. There's no Vite plugin and no build hook. Each script reads the content, writes files into `public/`, and prints one line saying what it made:

```
seo: 4 case studies, 6 internal post(s), 0 external post(s) -> sitemap.xml, llms.txt, rss.xml
```

I kept them as separate scripts on purpose. When I'm tweaking the image design I run `pnpm generate:previews` and nothing else. The scripts write ordinary files and I commit them, so a new post shows up in the diff as one Markdown file, one PNG, and a few lines each in the sitemap, the feed and `llms.txt`. If a script writes something wrong, I see it in review before anyone sees it live.

The frontmatter is the only metadata I write:

```md
---
title: 'This site is supposed to rebuild itself every Monday'
description: 'One or two sentences for cards and SEO.'
date: 2026-12-01
tags: [tooling, typescript, cloudflare]
---
```

The title becomes the page title, the share-card title and the text on the preview image. The description goes into the meta tags, the RSS item and `llms.txt`. The date sorts every list and sets `lastmod` in the sitemap. Add `draft: 'true'` and the post drops out of all of them.

## Share images without a browser

The usual way to make share images is to render HTML in a headless browser and take a screenshot. That means shipping Chromium into the build to make a 1200×630 picture. I build an SVG as a template string instead and hand it to `sharp`, which turns it into a PNG.

SVG has no text wrapping, so the script decides where lines break. It doesn't measure fonts. It guesses, by character class:

```js
function estimateTextWidth(value, fontSize) {
  let units = 0
  for (const character of value) {
    if (/\s/.test(character)) units += 0.3
    else if (WIDE_CHARS.has(character)) units += 0.88
    else if (NARROW_CHARS.has(character)) units += 0.3
    else if (/[A-Z0-9]/.test(character)) units += 0.66
    else units += 0.56
  }
  return units * fontSize
}
```

An `M` counts as 0.88 of the font size, an `i` as 0.3. The script tries sizes from 78px down and keeps the first one that fits the title in three lines or fewer. A title that would take exactly four lines gets 52px instead. The guess is off by a few pixels on most titles. Nobody can tell on a share card, and it keeps font files and a layout engine out of the build.

The script draws the title three times. A red copy and a blue copy sit slightly offset behind a white one, the same out-of-register look as the headings on the site. Along the bottom runs a row of 53 bars, my GitHub contributions for each week of the year before the post's date. So every preview image carries a small record of what my year looked like before I wrote it. That part is vanity, and I like it anyway.

Case studies get the same treatment. The image script imports the case study list straight from `src/data/work.ts`. Node strips TypeScript types on import, so a `.mjs` build script reads the same typed data the site renders, with no compile step in between.

## Generating includes deleting

The part of generation people skip is cleanup. Rename a post's slug and a naive script makes a new image and leaves the old one in `public/` forever, still served and still indexed. So both image scripts start by working out which files should exist, then delete the rest:

```js
const expectedFiles = new Set(posts.map((post) => `${post.slug}.png`))

for (const file of readdirSync(previewDir)) {
  if (file.endsWith('.png') && !expectedFiles.has(file)) {
    rmSync(join(previewDir, file))
  }
}
```

Without those lines, `public/blog` would fill up with images for posts that no longer exist under that name. The sitemap and the RSS feed don't need this, because the script rewrites them whole on every build.

## Half the file is mine, half is the script's

`llms.txt` is the site in plain Markdown, for language models. I wrote most of it by hand: who I am, the case studies, the other work. Only the list of posts is generated. The script finds the `## Notes (blog)` heading, replaces everything up to the next `## ` heading, and leaves the rest of the file alone.

A fully generated file would mean writing my bio in a template string inside a build script. A fully hand-written one would go stale the first time I forgot to add a post. So the script gets one section and I keep the rest.

There's also an `AGENTS.md` at the site root, written entirely by hand. It uses the same format we put in every SmokeTrees service repo, except this one is for agents reading the site instead of agents writing code in it. Its rules include "credit the team" and "do not invent client detail". I wrote about why [agents need those rules spelled out](/blog/backend-template-for-developers-and-ai-agents) when we built our backend template.

## The data is a snapshot, not a fetch

The homepage draws every week of my GitHub activity since October 2019 as a bar chart, and the preview images use the same data. The obvious way to get it is to call GitHub's API during the build. I didn't, for two reasons. The build Cloudflare runs on push has no GitHub token. And a build that depends on someone else's API being up can fail for reasons that have nothing to do with my code.

So a separate script, `fetch-contributions.mjs`, pulls the calendar from GitHub's GraphQL API and writes it to `src/data/contributions.json`, which lives in the repo. Seven years of daily counts is about 2,600 numbers, so each day is one base-36 token in a comma-separated string. A day with 14 contributions is `e`. The file stays small enough to read in a diff, and parsing it takes one `split` and a `parseInt`.

The snapshot needs refreshing, and that's the part meant to run without me. A GitHub Action fires every Monday morning:

```yaml
on:
  schedule:
    # Mondays, 06:00 IST
    - cron: '30 0 * * 1'
```

It fetches the calendar, runs the full build, deploys to Cloudflare, and only then commits the new data back to `master`. The order is deliberate. If the deploy fails, nothing gets committed, so the repository never claims data the live site doesn't have. The build regenerates every share image too, so the Monday run refreshes those as well. On a week where I don't touch the site, it still rebuilds itself.

That's the design, anyway.

## It failed for seven weeks

When I sat down to write this post, I opened the Action's run history to see how long a run takes. It had run eight times, every Monday since 12 October. It had failed eight times.

The fetch worked and the build worked. Then `wrangler deploy` asked the Cloudflare API for the account's Workers subdomain and got back `Authentication error [code: 10000]`. The token in the repository secrets couldn't do what the deploy needed, and the run died about 35 seconds in.

The ordering did its job. The deploy failed, so the commit step never ran, and `master` kept matching the live site. The contribution data in both was seven weeks old, but they agreed.

Nothing on the site looked broken. The pages loaded and the posts were all there. The only symptom was in the share images, where the bars along the bottom stopped on 13 October. The first build of this post's preview had seven flat bars at the end.

I fixed the token and re-ran the last failed run. It went green, deployed, and committed the new data, which is why the bars on this post's image reach all the way to today.

I've already written [a whole post](/blog/configuration-is-code-nobody-tests) about config that rots while nobody touches it, and then I did it here. A scheduled job nobody watches is config nobody tests. Fixing the token was the easy part. The harder fix is making the next failure loud, so it doesn't take another blog post to find it.

## Cloudflare Workers sets some rules

The site runs on Cloudflare Workers, and a few choices exist only because of that.

Shiki highlights code blocks on the server. Its default regex engine is WASM, and Workers won't compile WASM at runtime, so the site uses Shiki's JavaScript regex engine instead. That engine gets ten bundled languages, among them TypeScript, Go, SQL and shell. A code fence in any other language falls back to plain text instead of failing.

Markdown stays on the server. Post pages load through TanStack Start server functions, which run in place during server rendering and become a fetch on client-side navigation. The Markdown parser and the post bodies never reach the browser bundle. Index pages read only frontmatter, so the homepage never loads the Markdown parser or the highlighter.

There's no frontmatter library either. The parser is a regex and a loop over lines, about twenty lines long, with no dependency to audit or to break on a Worker.

## What I'd clean up

Writing this post made me read all of it again, and it isn't as tidy as the rest of this suggests. That frontmatter parser exists three times, once in the site and once in each of two build scripts. The SEO script finds case study slugs in `work.ts` with a regex that expects exactly four spaces of indentation, while the image script imports the same file. Both work today. The regex one breaks the first time the formatting changes.

Neither of those has bitten me yet. They're the same kind of drift this setup exists to prevent, sitting inside the setup itself.

## Derive it, commit it, read the diff

If a file can be computed from something you already write, compute it in the build and stop keeping it in sync by hand. Commit the output, so every change to it shows up in review as a diff you can read, like code. Put cleanup in the generator, because a script that only adds files leaves stale ones behind. And if a scheduled job does any of this, send its failures somewhere you'll see them. A job that fails quietly every week looks exactly like one that works.

The scripts are plain Node, and `sharp` is the only package they import. Most of the work was deciding which file owns which fact.

If you want the parts of this site that aren't built for any good reason, press `/` on any page and type `help`.
