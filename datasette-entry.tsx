import React from "react";
import { createRoot } from "react-dom/client";
import Breakdown from "./components/Breakdown";
import { setWasmBasePath } from "./lib/database";

declare global {
  interface Window {
    __DATASETTE_CSV_URL?: string;
    __DATASETTE_DB_URL?: string;
    __DATASETTE_TITLE?: string;
    __DATASETTE_STATIC_URL?: string;
  }
}

if (window.__DATASETTE_STATIC_URL) {
  setWasmBasePath(window.__DATASETTE_STATIC_URL);
}

const directCsvUrl = window.__DATASETTE_CSV_URL || undefined;
const directDbUrl = window.__DATASETTE_DB_URL || undefined;
const title = window.__DATASETTE_TITLE || undefined;

const container = document.getElementById("breakdown-root");
if (container) {
  const root = createRoot(container);
  root.render(<Breakdown directCsvUrl={directCsvUrl} directDbUrl={directDbUrl} title={title} hideImport />);
}
