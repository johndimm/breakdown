# Breakdown

Interactive pivot-style data exploration. Load any CSV and instantly explore it with dimensions, measures, and drill-down filtering.

**Live demo:** [breakdown.johndimm.org](https://breakdown.johndimm.org/)

## Features

- Load data from a URL or file upload, or query a MySQL or Postgres database in place (local runs only)
- Summary tables for large fact tables
- Auto-detects dimensions (text categories) and measures (numeric aggregates)
- Multi-value column splitting (e.g., "Action, Comedy" into separate values)
- Awards text parsing into numeric columns
- Smart column classification with a settings page to override
- Click a dimension to group by it, click a value to filter
- Prev/next navigation through filtered values
- Inline detail expansion by clicking the count
- Full-text search across all text columns
- Bar chart visualization on the report
- Summary and detail views with CSV export

## Sample Datasets

- **Movies** - IMDB movies with ratings, genres, directors, awards, and box office data (~2015)
- **Olympics** - Summer Olympic medalists by country, sport, discipline, and event (~2012)

## Under the Hood

- Next.js with client-side components
- In-browser SQLite via sql.js (WASM) - no server-side database needed for CSV
- CSV parsing with PapaParse
- MySQL and Postgres through a server-side API route that runs SQL in read-only transactions; tables are not copied. The route is off except under `npm run dev`

## Large fact tables

A summary table is a `GROUP BY` of the fact table on the dimensions, with every measure. It drives the display, and the fact table is used for detail. Dimensions are left out as needed to keep it small.

- **Files and URLs:** over 100,000 rows, Breakdown builds a summary of at most 50,000 rows in SQLite. The first three dimensions get priority.
- **MySQL and Postgres:** at 100,000 rows or more, Breakdown shows the SQL to build the summary. Run it yourself, as a user who can create tables, then click "Explore the summary". When you connect again, an existing `<table>_summary` is found automatically. It is not refreshed when the fact table changes.

In a summary built by that SQL, a dimension keeps its name, a summed measure `m` is `m__sum`, an averaged one is `m__sum` and `m__cnt`, and `__rows` is the number of fact rows.

Connect as a user with only SELECT permission. A read-only transaction blocks writes to tables, but not functions such as `lo_export` that a superuser can call.

## Getting Started

```bash
npm install
npm run dev
```

Navigate to http://localhost:3000

`npm run dev` listens on 127.0.0.1 only, and is the one way to turn on database connections. They are off on Vercel, under `npm start`, and under plain `npx next dev`. To open Breakdown from a phone or another computer during development, use `npx next dev`.

## Video Demo (original version)

[![breakdown](https://img.youtube.com/vi/Utme6aFwtxM/0.jpg)](https://youtu.be/Utme6aFwtxM)
