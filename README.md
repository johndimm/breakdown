# Breakdown

Interactive pivot-style data exploration. Load any CSV and instantly explore it with dimensions, measures, and drill-down filtering.

**Live demo:** [breakdown.johndimm.org](https://breakdown.johndimm.org/)

## Features

- Load data from a URL, file upload, or MySQL database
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
- Optional MySQL connection via server-side API route

## Getting Started

```bash
npm install
npm run dev
```

Navigate to http://localhost:3000

## Video Demo (original version)

[![breakdown](https://img.youtube.com/vi/Utme6aFwtxM/0.jpg)](https://youtu.be/Utme6aFwtxM)
