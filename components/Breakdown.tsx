"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Papa from "papaparse";
import { parseSQLite, setWasmUrl, detectFormat, readFile, loadOverrides, saveOverrides } from "dataset-reader";
import type { Overrides, Repeated } from "dataset-reader";
import { OpenPage } from "dataset-reader/reader/open-page.js";
import { BreakdownDatabase, DatasetMeta, Filters, ETC, MAX_DIMENSION_CARDINALITY, baseOf, getWasmUrl } from "@/lib/database";
import type { BreakdownSource } from "@/lib/source";
import { ServerDatabase } from "@/lib/server-database";
import { MAX_DETAIL_ROWS } from "@/lib/sql";
import Banner from "./Banner";
import ServerSource, { EMPTY_SERVER_FORM } from "./ServerSource";
import Dimension from "./Dimension";
import Report from "./Report";
import Detail from "./Detail";
import Footer from "./Footer";

type Layout = "top" | "left";
const LAYOUT_KEY = "breakdown:layout";

// What was opened while a URL dataset was showing, on its way to "/": the address
// must stop naming that dataset, and its title and image base don't apply to it.
type Opened =
  | { kind: "file"; result: Awaited<ReturnType<typeof readFile>>; name: string }
  | { kind: "server"; db: ServerDatabase; name: string; form: typeof EMPTY_SERVER_FORM };
let opened: Opened | null = null;

function isVisible(meta: DatasetMeta, dim: string, counts: Record<string, number>, filters: Filters, groupBy: string) {
  if (filters[dim] != null) return true;
  if (dim.endsWith(ETC) && meta.multiValueColumns.has(baseOf(dim))) {
    if (filters[baseOf(dim)] == null) return false;
  }
  const c = counts[dim] || 0;
  if (c > MAX_DIMENSION_CARDINALITY) return false;
  // A dimension with a single value has nothing to break down.
  if (c <= 1 && dim !== groupBy) return false;
  return true;
}

function bestGroupBy(meta: DatasetMeta, counts: Record<string, number>, filters: Filters, exclude?: string) {
  return (
    meta.dimensions.find(
      (d) => d !== exclude && filters[d] == null && !d.endsWith(ETC) && (counts[d] || 0) > 1 && (counts[d] || 0) <= MAX_DIMENSION_CARDINALITY
    ) || ""
  );
}

interface BreakdownProps {
  csvUrl?: string;
  imageBaseUrl?: string;
  directCsvUrl?: string;
  directDbUrl?: string;
  title?: string;
  viewSql?: string;
  hideImport?: boolean;
}

export default function Breakdown({ csvUrl, imageBaseUrl, directCsvUrl, directDbUrl, title: initialTitle, viewSql, hideImport }: BreakdownProps) {
  // Files and URLs are loaded into browser SQLite; server databases are queried in place.
  const dbRef = useRef<BreakdownDatabase>(new BreakdownDatabase());
  const [db, setDb] = useState<BreakdownSource>(dbRef.current);
  const [totalRows, setTotalRows] = useState(0);
  const [queryError, setQueryError] = useState("");
  // Number of the latest click, so a slower, older one can't overwrite it.
  const clickRef = useRef(0);
  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [loading, setLoading] = useState(!!(csvUrl || directCsvUrl || directDbUrl || opened));
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(initialTitle);
  // Rows as read, before analysis, so schema edits can be re-applied.
  const rawRef = useRef<{ rows: Record<string, string>[]; sql?: string; table?: string; repeated?: Repeated[] } | null>(null);
  const [source, setSource] = useState<{ name?: string; url?: string; sql?: string; table?: string } | null>(null);
  const [overrides, setOverrides] = useState<Overrides>({});

  const [groupBy, setGroupBy] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const [lastFilter, setLastFilter] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [dimValues, setDimValues] = useState<Record<string, string[]>>({});
  const [showSummary, setShowSummary] = useState(true);
  const [showImport, setShowImport] = useState(false);
  const [barMeasure, setBarMeasure] = useState("count");
  const [searchText, setSearchText] = useState("");
  const [activeSearch, setActiveSearch] = useState("");

  const [serverForm, setServerForm] = useState(() => (opened?.kind === "server" ? opened.form : EMPTY_SERVER_FORM));

  // Where the dimensions go. A setting of this browser, not of the dataset.
  const [layout, setLayout] = useState<Layout>("top");
  useEffect(() => {
    try {
      if (localStorage.getItem(LAYOUT_KEY) === "left") setLayout("left");
    } catch {
      // No storage: use the default.
    }
  }, []);

  function changeLayout(next: Layout) {
    setLayout(next);
    try {
      localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // No storage: the choice lasts until the page is reloaded.
    }
  }

  const resetForNewData = useCallback(async (next: BreakdownSource) => {
    const newMeta = next.meta;
    if (!newMeta) throw new Error("No data found");
    const [initialCounts, total] = await Promise.all([
      next.queryCounts(newMeta.dimensions, {}, ""),
      next.getTotalRows({}, ""),
    ]);
    clickRef.current++;
    setDb(next);
    setTotalRows(total);
    setQueryError("");
    setCounts(initialCounts);
    setMeta(newMeta);
    setGroupBy(bestGroupBy(newMeta, initialCounts, {}) || newMeta.dimensions[0] || "");
    setFilters({});
    setLastFilter(null);
    setDimValues({});
    setActiveSearch("");
    setSearchText("");
  }, []);

  const overridesKey = (src: { name?: string; url?: string } | null) => (src ? src.url || (src.name ? "file:" + src.name : "") : "");

  // A new dataset: remember the raw rows and apply any saved schema edits.
  const loadRows = useCallback(
    async (rows: Record<string, string>[], sourceSql?: string, table?: string, src?: { name?: string; url?: string }, repeated?: Repeated[]) => {
      const s = { ...(src || {}), sql: sourceSql, table };
      const ov = loadOverrides(overridesKey(s));
      rawRef.current = { rows, sql: sourceSql, table, repeated };
      setSource(s);
      setOverrides(ov);
      await dbRef.current.loadRows(rows, { imageBaseUrl, viewSql: sourceSql, overrides: ov, repeated });
      await resetForNewData(dbRef.current);
    },
    [imageBaseUrl, resetForNewData]
  );

  // Schema edits from the Open page: re-run the analysis and reload.
  async function applyOverrides(ov: Overrides) {
    const raw = rawRef.current;
    if (!raw) return;
    saveOverrides(overridesKey(source), ov);
    setOverrides(ov);
    setShowImport(false);
    setLoading(true);
    try {
      await dbRef.current.loadRows(raw.rows, { imageBaseUrl, viewSql: raw.sql, overrides: ov, repeated: raw.repeated });
      await resetForNewData(dbRef.current);
    } catch (err: unknown) {
      setError("Error applying changes: " + (err instanceof Error ? err.message : String(err)));
      setShowImport(true);
    } finally {
      setLoading(false);
    }
  }

  const loadData = useCallback(
    async (csvText: string, src?: { name?: string; url?: string }, sql?: string) => {
      setLoading(true);
      setError(null);

      try {
        const parsed = Papa.parse<Record<string, string>>(csvText, {
          header: true,
          skipEmptyLines: true,
        });

        if (parsed.errors.length > 0 && parsed.data.length === 0) {
          setError("Failed to parse CSV: " + parsed.errors[0].message);
          setLoading(false);
          return;
        }
        await loadRows(parsed.data, sql, undefined, src);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading data: " + message);
      } finally {
        setLoading(false);
      }
    },
    [loadRows]
  );

  const loadSqlite = useCallback(
    async (buffer: ArrayBuffer, src?: { name?: string; url?: string }) => {
      setLoading(true);
      setError(null);
      try {
        setWasmUrl(new URL(getWasmUrl(), window.location.href).href);
        const result = await parseSQLite(buffer);
        await loadRows(result.rows, result.sql, result.source, src, result.repeated);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading database: " + message);
      } finally {
        setLoading(false);
      }
    },
    [loadRows]
  );

  // Fetch CSV from URL (proxied for cross-origin, direct for same-origin)
  useEffect(() => {
    const url = directCsvUrl || csvUrl;
    if (!url) return;
    setLoading(true);
    const fetchUrl = directCsvUrl ? url : `/api/fetch-csv?url=${encodeURIComponent(url)}`;
    const isSqlite = detectFormat(url) === "sqlite";
    const src = { url, name: initialTitle || url };
    fetch(fetchUrl)
      .then((res): Promise<ArrayBuffer | string> => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return isSqlite ? res.arrayBuffer() : res.text();
      })
      .then((body: ArrayBuffer | string) => {
        if (isSqlite) return loadSqlite(body as ArrayBuffer, src);
        return loadData(body as string, src, viewSql);
      })
      .catch((err) => {
        setError(`Failed to fetch data: ${err.message}`);
        setLoading(false);
      });
  }, [csvUrl, directCsvUrl, viewSql, initialTitle, loadData, loadSqlite]);

  // Refresh counts when the selection changes, and move groupBy if it no longer makes sense.
  useEffect(() => {
    if (!meta) return;
    let current = true;
    (async () => {
      try {
        const newCounts = await db.queryCounts(meta.dimensions, filters, activeSearch);
        if (!current) return;
        setQueryError("");
        setCounts(newCounts);
        setGroupBy((g) => {
          const c = newCounts[g] || 0;
          const ok = g && (filters[g] != null || (c > 1 && c <= MAX_DIMENSION_CARDINALITY));
          return ok ? g : bestGroupBy(meta, newCounts, filters) || g;
        });
      } catch (err: unknown) {
        if (current) setQueryError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      current = false;
    };
  }, [db, meta, filters, activeSearch]);

  async function addFilter(dim: string, value: string) {
    const click = ++clickRef.current;
    const nextFilters = { ...filters, [dim]: value };
    try {
      let values: string[] | null = null;
      if (!dimValues[dim]?.includes(value)) {
        const others = { ...filters };
        delete others[dim];
        values = await db.getDistinctValues(dim, others, activeSearch);
      }
      // Selecting a value of the grouped dimension: move on to another dimension.
      let nextGroupBy = "";
      if (dim === groupBy && meta) {
        const newCounts = await db.queryCounts(meta.dimensions, nextFilters, activeSearch);
        const etcDim = baseOf(dim) + ETC;
        if (meta.multiValueColumns.has(baseOf(dim)) && nextFilters[etcDim] == null && (newCounts[etcDim] || 0) > 1) {
          nextGroupBy = etcDim;
        } else {
          nextGroupBy = bestGroupBy(meta, newCounts, nextFilters, dim);
        }
      }
      if (click !== clickRef.current) return;
      if (values) {
        const vals = values;
        setDimValues((prev) => ({ ...prev, [dim]: vals }));
      }
      setFilters(nextFilters);
      setLastFilter(dim);
      if (nextGroupBy) setGroupBy(nextGroupBy);
    } catch (err: unknown) {
      if (click === clickRef.current) setQueryError(err instanceof Error ? err.message : String(err));
    }
  }

  function removeFilter(dim: string) {
    clickRef.current++;
    setFilters((prev) => {
      const next = { ...prev };
      delete next[dim];
      const etcDim = dim + ETC;
      if (next[etcDim] != null) delete next[etcDim];
      return next;
    });
    if (lastFilter === dim || lastFilter === dim + ETC) setLastFilter(null);
  }

  function slideDim(dim: string, currentValue: string, direction: number) {
    const vals = dimValues[dim] || [];
    const idx = vals.indexOf(currentValue);
    if (idx === -1) return;
    const newIdx = (idx + direction + vals.length) % vals.length;
    addFilter(dim, vals[newIdx]);
  }

  const handleDimValuesUpdated = useCallback(
    (dim: string, values: string[]) => {
      setDimValues((prev) => {
        if (prev[dim] && prev[dim].length > values.length) return prev;
        return { ...prev, [dim]: values };
      });
    },
    []
  );

  function handleSearch() {
    setActiveSearch(searchText);
  }

  // Fetch SQLite database from URL
  useEffect(() => {
    if (!directDbUrl) return;
    setLoading(true);
    fetch(directDbUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buffer) => loadSqlite(buffer, { url: directDbUrl, name: initialTitle || directDbUrl }))
      .catch((err) => {
        setError(`Failed to fetch database: ${err.message}`);
        setLoading(false);
      });
  }, [directDbUrl, initialTitle, loadSqlite]);

  // Leave the Open page when the load starts, not when it ends, so that
  // clicking Open during the load sticks.
  async function openFile(file: File) {
    setShowImport(false);
    setLoading(true);
    setError(null);
    let result: Awaited<ReturnType<typeof readFile>>;
    try {
      setWasmUrl(new URL(getWasmUrl(), window.location.href).href);
      result = await readFile(file);
    } catch (err: unknown) {
      fileFailed(file.name, err);
      setLoading(false);
      return;
    }
    if (csvUrl) {
      opened = { kind: "file", result, name: file.name };
      window.history.pushState(null, "", "/");
      return;
    }
    await showFile(result, file.name);
  }

  function fileFailed(name: string, err: unknown) {
    setError(`Could not read ${name}: ${err instanceof Error ? err.message : String(err)}`);
    setShowImport(true);
  }

  async function showFile(result: Awaited<ReturnType<typeof readFile>>, name: string) {
    try {
      setTitle(name.replace(/\.[^.]+$/, ""));
      await loadRows(result.rows, result.sql, result.source, { name }, result.repeated);
    } catch (err: unknown) {
      fileFailed(name, err);
    } finally {
      setLoading(false);
    }
  }

  function openUrl(url: string, name?: string, imgBase?: string) {
    const p = new URLSearchParams({ url });
    if (name) p.set("title", name);
    if (imgBase) p.set("imageBaseUrl", imgBase);
    window.location.href = `/?${p.toString()}`;
  }

  async function exploreServer(next: ServerDatabase, name: string) {
    if (csvUrl) {
      opened = { kind: "server", db: next, name, form: serverForm };
      window.history.pushState(null, "", "/");
      return;
    }
    await resetForNewData(next);
    setShowImport(false);
    setTitle(name);
    setBarMeasure("count");
    setSource(null);
    setOverrides({});
    setError(null);
    rawRef.current = null;
  }

  useEffect(() => {
    if (csvUrl || !opened) return;
    const next = opened;
    opened = null;
    if (next.kind === "file") {
      showFile(next.result, next.name);
    } else {
      exploreServer(next.db, next.name)
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err));
          setShowImport(true);
        })
        .finally(() => setLoading(false));
    }
    // Once, on arrival at "/".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const aggregates = useMemo(
    () => meta?.measures.filter((m) => m !== "count") || [],
    [meta]
  );
  const pageTitle = title || "Breakdown";
  const description = meta
    ? `${totalRows.toLocaleString()} rows, ${meta.dimensions.filter((d) => !d.endsWith(ETC)).length} dimensions, ${aggregates.length} measures` +
      (meta.summary ? `, summarized in ${meta.summary.rows.toLocaleString()} rows` : "") +
      (db instanceof ServerDatabase && db.summaryTable ? `, from ${db.summaryTable}` : "")
    : "";

  function goHome() {
    setShowImport(true);
  }

  function goExplore() {
    setShowImport(false);
  }

  const page = (!meta && !loading) || showImport ? "import" as const : "explore" as const;

  const banner = (
    <Banner
      title={pageTitle}
      description={description}
      searchText={searchText}
      onSearchChange={setSearchText}
      onSearch={handleSearch}
      showSummary={showSummary}
      onToggleSummary={() => setShowSummary(!showSummary)}
      onGoHome={goHome}
      onGoExplore={goExplore}
      hasData={!!meta}
      page={page}
      hideImport={hideImport}
    />
  );

  const appSettings = meta ? (
    <>
      <h3>Breakdown</h3>
      <label>
        Bar chart based on:{" "}
        <select value={barMeasure} onChange={(e) => setBarMeasure(e.target.value)}>
          {aggregates.map((m) => (
            <option key={m} value={m}>{(meta.labels[m] || m).replace(/_/g, " ")}</option>
          ))}
          <option value="count">count</option>
        </select>
      </label>
      <label style={{ marginLeft: 16 }}>
        Dimensions:{" "}
        <select value={layout} onChange={(e) => changeLayout(e.target.value as Layout)}>
          <option value="top">across the top</option>
          <option value="left">left panel</option>
        </select>
      </label>
      {source?.sql && (
        <button
          className="dsr-btn"
          style={{ marginLeft: 16 }}
          onClick={() => {
            const csv = dbRef.current.exportViewCsv();
            if (!csv) return;
            const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${title || "data"}.csv`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          Download the joined table as CSV
        </button>
      )}
    </>
  ) : null;

  // The Open page shows the settings only along with a schema, and a server
  // database doesn't have one there, so they follow the server card.
  const serverSource = (
    <>
      <ServerSource form={serverForm} onFormChange={setServerForm} onExplore={exploreServer} />
      {db instanceof ServerDatabase && <div className="dsr-card">{appSettings}</div>}
    </>
  );

  // The Open page: choose a dataset, review the analysis, edit the schema.
  if ((!meta && !loading) || showImport) {
    return (
      <div className="breakdown-app">
        {banner}
        <OpenPage
          app="breakdown"
          analysis={meta && db === dbRef.current ? dbRef.current.analysis : null}
          source={source}
          overrides={overrides}
          loading={loading}
          error={error}
          onOpenUrl={openUrl}
          onOpenFile={openFile}
          onApply={applyOverrides}
          onExplore={goExplore}
          extraSources={hideImport ? undefined : serverSource}
          appSettings={appSettings}
          hideSources={hideImport}
        />
        <Footer />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="breakdown-app">
        {banner}
        <div className="loading">
          <div className="spinner" />
          <p>Loading data...</p>
        </div>
        <Footer />
      </div>
    );
  }

  if (error) {
    return (
      <div className="breakdown-app">
        {banner}
        <div className="error-screen">
          <h2>Error</h2>
          <p>{error}</p>
          <button onClick={() => { setError(null); setMeta(null); }}>
            Try again
          </button>
        </div>
        <Footer />
      </div>
    );
  }

  if (!meta) return null;

  return (
    <div className="breakdown-app">
      {banner}

      <div className={`content layout-${layout}`}>
        <div className="dimensions-div">
          {meta.dimensions
            .filter((dim) => isVisible(meta, dim, counts, filters, groupBy))
            .map((dim) => (
            <Dimension
              key={dim}
              name={dim}
              label={meta.labels[dim]}
              count={counts[dim] || 0}
              isGroupBy={dim === groupBy}
              selectedValue={filters[dim] ?? null}
              dimValues={dimValues[dim] || []}
              lastFilter={lastFilter}
              title=""
              onSetGroupBy={() => setGroupBy(dim)}
              onAddFilter={addFilter}
              onRemoveFilter={removeFilter}
              onSlideDim={slideDim}
            />
          ))}
          {!!meta.summary?.removed.length && (
            <div className="summary-note">
              Left out to keep the summary small:{" "}
              {meta.summary.removed.map((d) => (meta.labels[d] || d).replace(/_/g, " ")).join(", ")}
            </div>
          )}
        </div>

        <div className="main-panel">
          {queryError && <p className="server-error" role="alert">{queryError}</p>}
          {showSummary ? (
            <Report
              db={db}
              groupBy={groupBy}
              measures={meta.measures}
              aggregates={aggregates}
              measureAgg={meta.measureAgg}
              filters={filters}
              search={activeSearch}
              ordinal={meta.ordinal.has(groupBy)}
              labels={meta.labels}
              urlColumns={meta.urlColumns}
              imageBases={meta.imageBases}
              barMeasure={meta.measures.includes(barMeasure) ? barMeasure : "count"}
              onAddFilter={addFilter}
              onDimValuesUpdated={handleDimValuesUpdated}
            />
          ) : (
            <Detail
              db={db}
              filters={filters}
              search={activeSearch}
              urlColumns={meta.urlColumns}
              imageBases={meta.imageBases}
              maxRows={db instanceof ServerDatabase ? MAX_DETAIL_ROWS : undefined}
            />
          )}
        </div>
      </div>
      <Footer />
    </div>
  );
}
