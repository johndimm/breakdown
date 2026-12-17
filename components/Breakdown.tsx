"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Papa from "papaparse";
import { parseSQLite, setWasmUrl, detectFormat } from "dataset-reader";
import { BreakdownDatabase, DatasetMeta, Filters, ETC, baseOf, getWasmUrl } from "@/lib/database";
import Banner from "./Banner";
import Dimension from "./Dimension";
import Report from "./Report";
import Detail from "./Detail";
import SchemaReview from "./SchemaReview";
import Footer from "./Footer";

// Dimensions with more distinct values than this are hidden until the
// selection narrows them down.
const MAX_DIMENSION_CARDINALITY = 500;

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

const SAMPLE_DATASETS = [
  {
    name: "Movies",
    description: "IMDB movies with ratings, genres, directors, awards, and box office data.",
    asOf: "2015",
    url: "https://query.data.world/s/lt76nsufm5v76w2au4mmkksoh6wu6a",
  },
  {
    name: "Olympics",
    description: "Summer Olympic medalists by country, sport, discipline, and event.",
    asOf: "2012",
    url: "https://query.data.world/s/45jwacgkggx55n2p3yox4qyiug7n6l",
  },
];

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
  const dbRef = useRef<BreakdownDatabase>(new BreakdownDatabase());
  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [loading, setLoading] = useState(!!(csvUrl || directCsvUrl || directDbUrl));
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(initialTitle);

  const [groupBy, setGroupBy] = useState("");
  const [filters, setFilters] = useState<Filters>({});
  const [lastFilter, setLastFilter] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [dimValues, setDimValues] = useState<Record<string, string[]>>({});
  const [showSummary, setShowSummary] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [barMeasure, setBarMeasure] = useState("count");
  const [searchText, setSearchText] = useState("");
  const [activeSearch, setActiveSearch] = useState("");

  // File upload
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [customUrl, setCustomUrl] = useState("");

  // MySQL connection
  const [mysqlForm, setMysqlForm] = useState({
    host: "localhost",
    port: "3306",
    user: "",
    password: "",
    database: "",
    query: "",
  });

  const refreshCounts = useCallback(
    (dimensions: string[]) => {
      const newCounts = dbRef.current.queryCounts(dimensions, filters, activeSearch);
      setCounts(newCounts);
      return newCounts;
    },
    [filters, activeSearch]
  );

  const resetForNewData = useCallback(() => {
    const newMeta = dbRef.current.meta;
    if (!newMeta) throw new Error("No data found");
    const initialCounts = dbRef.current.queryCounts(newMeta.dimensions, {}, "");
    setCounts(initialCounts);
    setMeta(newMeta);
    setGroupBy(bestGroupBy(newMeta, initialCounts, {}) || newMeta.dimensions[0] || "");
    setFilters({});
    setLastFilter(null);
    setDimValues({});
    setActiveSearch("");
    setSearchText("");
    setShowImport(false);
    setShowSettings(false);
  }, []);

  const loadRows = useCallback(
    async (rows: Record<string, string>[], sourceSql?: string) => {
      await dbRef.current.loadRows(rows, { imageBaseUrl, viewSql: sourceSql });
      resetForNewData();
    },
    [imageBaseUrl, resetForNewData]
  );

  const loadData = useCallback(
    async (csvText: string) => {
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
        await loadRows(parsed.data);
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
    async (buffer: ArrayBuffer, tableName?: string) => {
      setLoading(true);
      setError(null);
      try {
        setWasmUrl(new URL(getWasmUrl(), window.location.href).href);
        const result = await parseSQLite(buffer, { table: tableName });
        await loadRows(result.rows, result.sql);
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
    fetch(fetchUrl)
      .then((res): Promise<ArrayBuffer | string> => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return isSqlite ? res.arrayBuffer() : res.text();
      })
      .then((body: ArrayBuffer | string) => {
        if (isSqlite) return loadSqlite(body as ArrayBuffer);
        return loadData(body as string).then(() => {
          if (viewSql) dbRef.current.viewSql = viewSql;
        });
      })
      .catch((err) => {
        setError(`Failed to fetch data: ${err.message}`);
        setLoading(false);
      });
  }, [csvUrl, directCsvUrl, viewSql, loadData, loadSqlite]);

  // Refresh counts when the selection changes, and move groupBy if it no longer makes sense.
  useEffect(() => {
    if (!meta) return;
    const newCounts = refreshCounts(meta.dimensions);
    const c = newCounts[groupBy] || 0;
    const ok = groupBy && (filters[groupBy] != null || (c > 1 && c <= MAX_DIMENSION_CARDINALITY));
    if (!ok) {
      const next = bestGroupBy(meta, newCounts, filters);
      if (next && next !== groupBy) setGroupBy(next);
    }
  }, [meta, filters, activeSearch, refreshCounts, groupBy]);

  function addFilter(dim: string, value: string) {
    const nextFilters = { ...filters, [dim]: value };
    if (!dimValues[dim] || !dimValues[dim].includes(value)) {
      const vals = dbRef.current.getDistinctValues(dim, { ...filters, [dim]: undefined as unknown as string }, activeSearch);
      setDimValues((prev) => ({ ...prev, [dim]: vals }));
    }
    setFilters(nextFilters);
    setLastFilter(dim);

    // Selecting a value of the grouped dimension: move on to another dimension.
    if (dim === groupBy && meta) {
      const newCounts = dbRef.current.queryCounts(meta.dimensions, nextFilters, activeSearch);
      const etcDim = baseOf(dim) + ETC;
      if (meta.multiValueColumns.has(baseOf(dim)) && nextFilters[etcDim] == null && (newCounts[etcDim] || 0) > 1) {
        setGroupBy(etcDim);
      } else {
        const best = bestGroupBy(meta, newCounts, nextFilters, dim);
        if (best) setGroupBy(best);
      }
    }
  }

  function removeFilter(dim: string) {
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
      .then((buffer) => loadSqlite(buffer))
      .catch((err) => {
        setError(`Failed to fetch database: ${err.message}`);
        setLoading(false);
      });
  }, [directDbUrl, loadSqlite]);

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const nameWithoutExt = file.name.replace(/\.[^.]+$/, "");
    setTitle(nameWithoutExt);
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (ext === "db" || ext === "sqlite" || ext === "sqlite3") {
      const reader = new FileReader();
      reader.onload = (evt) => {
        const buffer = evt.target?.result as ArrayBuffer;
        loadSqlite(buffer);
      };
      reader.readAsArrayBuffer(file);
    } else {
      const reader = new FileReader();
      reader.onload = (evt) => {
        const text = evt.target?.result as string;
        loadData(text);
      };
      reader.readAsText(file);
    }
  }

  async function mysqlQuery(query: string): Promise<string> {
    const res = await fetch("/api/mysql-query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        host: mysqlForm.host,
        port: parseInt(mysqlForm.port) || 3306,
        user: mysqlForm.user,
        password: mysqlForm.password,
        database: mysqlForm.database,
        query,
      }),
    });
    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return res.text();
  }

  async function handleMysqlConnect() {
    if (!mysqlForm.query.trim()) {
      setError("Enter a SQL query.");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const text = await mysqlQuery(mysqlForm.query);
      await loadData(text);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown error";
      setError(`MySQL error: ${message}`);
      setLoading(false);
    }
  }

  const aggregates = useMemo(
    () => meta?.measures.filter((m) => m !== "count") || [],
    [meta]
  );
  const pageTitle = title || "Breakdown";
  const description = meta
    ? `${dbRef.current.getTotalRows({}, "").toLocaleString()} rows, ${meta.dimensions.filter((d) => !d.endsWith(ETC)).length} dimensions, ${aggregates.length} measures`
    : "";

  function goHome() {
    setShowImport(true);
    setShowSettings(false);
  }

  function goExplore() {
    setShowImport(false);
    setShowSettings(false);
  }

  const page = (!meta && !loading) || showImport ? "import" as const : showSettings ? "settings" as const : "explore" as const;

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
      onOpenSettings={() => { setShowSettings(true); setShowImport(false); }}
      hasData={!!meta}
      page={page}
      hideImport={hideImport}
    />
  );

  // Show import UI
  if ((!meta && !loading) || showImport) {
    return (
      <div className="breakdown-app">
        {banner}
        <div className="import-screen">
          <p className="catalog-subtitle">
            Interactive pivot-style data exploration.
          </p>

          <div className="import-sections">
          <div className="import-card">
            <h3>From the Internet</h3>
            <div className="sample-list">
              {SAMPLE_DATASETS.map((ds) => (
                <a
                  key={ds.name}
                  className="sample-item"
                  href={`/?url=${encodeURIComponent(ds.url)}&title=${encodeURIComponent(ds.name)}`}
                >
                  <div className="sample-name">{ds.name}</div>
                  <div className="sample-desc">{ds.description}</div>
                  <div className="sample-date">Data as of {ds.asOf}</div>
                </a>
              ))}
            </div>
            <div className="url-form">
              <input
                type="text"
                placeholder="Paste a CSV URL"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && customUrl.trim()) {
                    window.location.href = `/?url=${encodeURIComponent(customUrl.trim())}`;
                  }
                }}
              />
              <button
                className="connect-btn"
                onClick={() => {
                  if (customUrl.trim()) {
                    window.location.href = `/?url=${encodeURIComponent(customUrl.trim())}`;
                  }
                }}
              >
                Load
              </button>
            </div>
          </div>

          <div className="import-card">
            <h3>From Your Computer (CSV or SQLite)</h3>
            <label className="import-btn">
              Choose File
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.tsv,.txt,.db,.sqlite,.sqlite3"
                onChange={handleFileUpload}
              />
            </label>
          </div>

          <div className="import-card">
            <h3>From a Database</h3>
            <div className="mysql-form">
              <div className="mysql-row">
                <input
                  type="text"
                  placeholder="Host"
                  value={mysqlForm.host}
                  onChange={(e) => setMysqlForm((f) => ({ ...f, host: e.target.value }))}
                />
                <input
                  type="text"
                  placeholder="Port"
                  value={mysqlForm.port}
                  onChange={(e) => setMysqlForm((f) => ({ ...f, port: e.target.value }))}
                  style={{ width: 70 }}
                />
              </div>
              <div className="mysql-row">
                <input
                  type="text"
                  placeholder="User"
                  value={mysqlForm.user}
                  onChange={(e) => setMysqlForm((f) => ({ ...f, user: e.target.value }))}
                />
                <input
                  type="password"
                  placeholder="Password"
                  value={mysqlForm.password}
                  onChange={(e) => setMysqlForm((f) => ({ ...f, password: e.target.value }))}
                />
              </div>
              <input
                type="text"
                placeholder="Database"
                value={mysqlForm.database}
                onChange={(e) => setMysqlForm((f) => ({ ...f, database: e.target.value }))}
              />
              <textarea
                placeholder="SELECT * FROM my_table"
                value={mysqlForm.query}
                onChange={(e) => setMysqlForm((f) => ({ ...f, query: e.target.value }))}
                rows={2}
              />
              <button className="connect-btn" onClick={handleMysqlConnect}>
                Connect &amp; Load
              </button>
            </div>
            {error && <p className="mysql-error">{error}</p>}
          </div>
        </div>
        </div>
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

  if (showSettings) {
    return (
      <div className="breakdown-app">
        {banner}
        <SchemaReview
          db={dbRef.current}
          meta={meta}
          barMeasure={barMeasure}
          onConfirm={(newMeta, newBarMeasure) => {
            setMeta(newMeta);
            setBarMeasure(newBarMeasure);
            const newCounts = dbRef.current.queryCounts(newMeta.dimensions, {}, "");
            setCounts(newCounts);
            setFilters({});
            setGroupBy(bestGroupBy(newMeta, newCounts, {}) || newMeta.dimensions[0] || "");
            setShowSettings(false);
          }}
        />
        <Footer />
      </div>
    );
  }

  return (
    <div className="breakdown-app">
      {banner}

      <div className="content">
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
        </div>

        <div className="main-panel">
          {showSummary ? (
            <Report
              db={dbRef.current}
              groupBy={groupBy}
              measures={meta.measures}
              aggregates={aggregates}
              measureAgg={meta.measureAgg}
              filters={filters}
              search={activeSearch}
              ordinal={meta.ordinal.has(groupBy)}
              labels={meta.labels}
              urlColumns={meta.urlColumns}
              barMeasure={barMeasure}
              onAddFilter={addFilter}
              onDimValuesUpdated={handleDimValuesUpdated}
            />
          ) : (
            <Detail db={dbRef.current} filters={filters} search={activeSearch} urlColumns={meta.urlColumns} />
          )}
        </div>
      </div>
      <Footer />
    </div>
  );
}
