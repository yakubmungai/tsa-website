# Tanzania Sharing Association website

Bilingual (English and Swahili) website for the Tanzania Sharing Association, a Houston nonprofit with 136 members.

Members use it to apply for membership, renew, and file funeral notices. Each form is validated and emailed straight to the association's admins, which replaced paper and back-and-forth texts. Turnaround went from days or weeks to instant, with 50+ submissions processed so far.

## Features

- English and Swahili on every page, switched with one toggle
- Membership, renewal and funeral notice forms that email admins on submit, including photo uploads of IDs
- Blog for announcements and event recaps
- Events page and the association's constitution (Katiba)
- SEO basics: sitemap, robots.txt, Open Graph image

## Stack

- Next.js 16 (App Router, server actions), React 19, TypeScript
- Tailwind CSS with shadcn/ui (Radix) components
- React Hook Form and Zod for validation
- Resend for transactional email

## Run it locally

```bash
npm install
cp .env.example .env.local   # add RESEND_API_KEY and ADMIN_EMAIL
npm run dev
```

## Project layout

- `src/app`: routes (home, membership, renewal, funeral-notice, blog, events, constitution)
- `src/features`: server actions for each form, plus blog content
- `src/components`: page sections and shared UI
- `docs/design`: original design mockups

## Status

The public site and forms are live. A member portal (accounts and dues tracking, PostgreSQL) is built on the `staging-env` branch and is waiting for board approval to launch.
