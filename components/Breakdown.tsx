"use client";

import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import Papa from "papaparse";
import { BreakdownDatabase, DatasetMeta } from "@/lib/database";
import Banner from "./Banner";
import Dimension from "./Dimension";
import Report from "./Report";
import Detail from "./Detail";
import SchemaReview from "./SchemaReview";
import Footer from "./Footer";

const MAX_DIMENSION_CARDINALITY = 1000;
const MAX_MULTIVALUE_CARDINALITY = 50;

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
  directCsvUrl?: string;
  directDbUrl?: string;
  title?: string;
  viewSql?: string;
  hideImport?: boolean;
}

export default function Breakdown({ csvUrl, directCsvUrl, directDbUrl, title: initialTitle, viewSql, hideImport }: BreakdownProps) {
  const dbRef = useRef<BreakdownDatabase>(new BreakdownDatabase());
  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [loading, setLoading] = useState(!!(csvUrl || directCsvUrl || directDbUrl));
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState(initialTitle);

  const [groupBy, setGroupBy] = useState("");
  const [filters, setFilters] = useState<Record<string, string>>({});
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

  const searchClause = useCallback(() => {
    if (!activeSearch || !meta) return "";
    const escaped = activeSearch.replace(/'/g, "''");
    const textCols = meta.columns.filter((c) => c.type === "TEXT");
    const likeParts = textCols.map((c) => `"${c.name}" LIKE '%${escaped}%'`);
    return likeParts.length > 0 ? `(${likeParts.join(" OR ")})` : "";
  }, [activeSearch, meta]);

  const buildWhereClause = useCallback(() => {
    const parts: string[] = [];
    for (const [dim, val] of Object.entries(filters)) {
      parts.push(`"${dim}" = '${val.replace(/'/g, "''")}'`);
    }
    const sc = searchClause();
    if (sc) parts.push(sc);
    return parts.join(" AND ");
  }, [filters, searchClause]);

  const refreshCounts = useCallback(
    (dimensions: string[]) => {
      const where = buildWhereClause();
      const newCounts = dbRef.current.queryCounts(dimensions, where);
      setCounts(newCounts);
    },
    [buildWhereClause]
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

        await dbRef.current.loadCSV(parsed.data);
        const newMeta = dbRef.current.meta;
        if (!newMeta) {
          setError("No data found in CSV");
          setLoading(false);
          return;
        }

        const initialCounts = dbRef.current.queryCounts(newMeta.dimensions, "");
        const mv = newMeta.multiValueColumns;
        const maxCard = (d: string) =>
          mv.has(d) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
        const dimSet = new Set(newMeta.dimensions.map((d) => d.toLowerCase()));
        newMeta.dimensions = newMeta.dimensions.filter((d) => {
          if ((initialCounts[d] || 0) <= 1) return false;
          const lower = d.toLowerCase();
          if (lower.endsWith("code") && dimSet.has(lower.slice(0, -4))) return false;
          if (lower.endsWith("_code") && dimSet.has(lower.slice(0, -5))) return false;
          return true;
        });
        const etcDims = newMeta.dimensions.filter((d) => d.endsWith("_etc"));
        const mainDims = newMeta.dimensions.filter((d) => !d.endsWith("_etc"));
        mainDims.sort((a, b) => {
          const ca = initialCounts[a] || 0;
          const cb = initialCounts[b] || 0;
          const aVisible = ca <= maxCard(a);
          const bVisible = cb <= maxCard(b);
          if (aVisible !== bVisible) return aVisible ? -1 : 1;
          return cb - ca;
        });
        const sorted: string[] = [];
        for (const d of mainDims) {
          sorted.push(d);
          const etc = d + "_etc";
          if (etcDims.includes(etc)) sorted.push(etc);
        }
        newMeta.dimensions = sorted;
        setCounts(initialCounts);
        setMeta(newMeta);
        const firstVisible = newMeta.dimensions.find(
          (d) => (initialCounts[d] || 0) <= maxCard(d)
        ) || newMeta.dimensions[0] || "";
        setGroupBy(firstVisible);
        setFilters({});
        setLastFilter(null);
        setDimValues({});
        setActiveSearch("");
        setSearchText("");
        setShowImport(false);
        setShowSettings(false);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading data: " + message);
      } finally {
        setLoading(false);
      }
    },
    []
  );

  // Fetch CSV from URL (proxied for cross-origin, direct for same-origin)
  useEffect(() => {
    const url = directCsvUrl || csvUrl;
    if (!url) return;
    setLoading(true);
    const fetchUrl = directCsvUrl ? url : `/api/fetch-csv?url=${encodeURIComponent(url)}`;
    fetch(fetchUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => loadData(text).then(() => {
        if (viewSql) dbRef.current.viewSql = viewSql;
      }))
      .catch((err) => {
        setError(`Failed to fetch CSV: ${err.message}`);
        setLoading(false);
      });
  }, [csvUrl, directCsvUrl, viewSql, loadData]);

  // Refresh counts when filters change, and fix groupBy if it's now too large
  useEffect(() => {
    if (!meta) return;
    refreshCounts(meta.dimensions);
    const newCounts = dbRef.current.queryCounts(meta.dimensions, buildWhereClause());
    const mv = meta.multiValueColumns;
    const maxCard = (d: string) =>
      mv.has(d) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
    const isGroupByVisible =
      (newCounts[groupBy] || 0) <= maxCard(groupBy) || filters[groupBy] != null;
    if (!isGroupByVisible) {
      const firstVisible = meta.dimensions.find(
        (d) => !d.endsWith("_etc") && (newCounts[d] || 0) <= maxCard(d)
      );
      if (firstVisible) setGroupBy(firstVisible);
    }
  }, [meta, filters, activeSearch, refreshCounts, groupBy, buildWhereClause]);

  function addFilter(dim: string, value: string) {
    if (!dimValues[dim] || !dimValues[dim].includes(value)) {
      const otherParts: string[] = [];
      for (const [d, v] of Object.entries(filters)) {
        if (d !== dim) otherParts.push(`"${d}" = '${v.replace(/'/g, "''")}'`);
      }
      const sc = searchClause();
      if (sc) otherParts.push(sc);
      const whereWithout = otherParts.join(" AND ");
      const vals = dbRef.current.getDistinctValues(dim, whereWithout);
      setDimValues((prev) => ({ ...prev, [dim]: vals }));
    }
    setFilters((prev) => ({ ...prev, [dim]: value }));
    setLastFilter(dim);

    // If filtering on the current groupBy, switch to a more interesting dimension
    if (dim === groupBy && meta) {
      const etcDim = dim + "_etc";
      const hasEtc = meta.dimensions.includes(etcDim);

      const newFilter = `"${dim}" = '${value.replace(/'/g, "''")}'`;
      const parts: string[] = [newFilter];
      for (const [d, v] of Object.entries(filters)) {
        if (d !== dim) parts.push(`"${d}" = '${v.replace(/'/g, "''")}'`);
      }
      const sc = searchClause();
      if (sc) parts.push(sc);
      const newWhere = parts.join(" AND ");
      const newCounts = dbRef.current.queryCounts(meta.dimensions, newWhere);

      if (hasEtc && (newCounts[etcDim] || 0) > 1) {
        setGroupBy(etcDim);
      } else {
        const mv = meta.multiValueColumns;
        const maxCard = (d: string) =>
          mv.has(d) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
        const best = meta.dimensions
          .filter((d) => d !== dim && !d.endsWith("_etc") && (newCounts[d] || 0) > 1 && (newCounts[d] || 0) <= maxCard(d))
          .sort((a, b) => (newCounts[b] || 0) - (newCounts[a] || 0))[0];
        if (best) setGroupBy(best);
      }
    }
  }

  function removeFilter(dim: string) {
    setFilters((prev) => {
      const next = { ...prev };
      delete next[dim];
      const etcDim = dim + "_etc";
      if (next[etcDim] != null) delete next[etcDim];
      return next;
    });
    if (lastFilter === dim || lastFilter === dim + "_etc") setLastFilter(null);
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

  const loadSqlite = useCallback(
    async (buffer: ArrayBuffer, tableName?: string) => {
      setLoading(true);
      setError(null);
      try {
        await dbRef.current.loadSqliteFile(buffer, tableName);
        const newMeta = dbRef.current.meta;
        if (!newMeta) {
          setError("No data found in database");
          setLoading(false);
          return;
        }

        const initialCounts = dbRef.current.queryCounts(newMeta.dimensions, "");
        const mv = newMeta.multiValueColumns;
        const maxCard = (d: string) =>
          mv.has(d) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
        const dimSet = new Set(newMeta.dimensions.map((d) => d.toLowerCase()));
        newMeta.dimensions = newMeta.dimensions.filter((d) => {
          if ((initialCounts[d] || 0) <= 1) return false;
          const lower = d.toLowerCase();
          if (lower.endsWith("code") && dimSet.has(lower.slice(0, -4))) return false;
          if (lower.endsWith("_code") && dimSet.has(lower.slice(0, -5))) return false;
          return true;
        });
        newMeta.dimensions.sort((a, b) => {
          const ca = initialCounts[a] || 0;
          const cb = initialCounts[b] || 0;
          const aVisible = ca <= maxCard(a);
          const bVisible = cb <= maxCard(b);
          if (aVisible !== bVisible) return aVisible ? -1 : 1;
          return cb - ca;
        });
        setCounts(initialCounts);
        setMeta(newMeta);
        const firstVisible = newMeta.dimensions.find(
          (d) => (initialCounts[d] || 0) <= maxCard(d)
        ) || newMeta.dimensions[0] || "";
        setGroupBy(firstVisible);
        setFilters({});
        setLastFilter(null);
        setDimValues({});
        setActiveSearch("");
        setSearchText("");
        setShowImport(false);
        setShowSettings(false);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Unknown error";
        setError("Error loading database: " + message);
      } finally {
        setLoading(false);
      }
    },
    []
  );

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

  const whereClause = buildWhereClause();
  const aggregates = useMemo(
    () => meta?.measures.filter((m) => m !== "count") || [],
    [meta]
  );
  const pageTitle = title || "Breakdown";
  const description = meta
    ? `${dbRef.current.getTotalRows("")} rows, ${meta.dimensions.length} dimensions, ${aggregates.length} measures`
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
            const newCounts = dbRef.current.queryCounts(newMeta.dimensions, "");
            setCounts(newCounts);
            const mv = newMeta.multiValueColumns;
            const maxCard = (d: string) =>
              mv.has(d) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
            const firstVisible = newMeta.dimensions.find(
              (d) => (newCounts[d] || 0) <= maxCard(d)
            ) || newMeta.dimensions[0] || "";
            setGroupBy(firstVisible);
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
            .filter((dim) => {
              if (dim.endsWith("_etc")) {
                const base = dim.slice(0, -4);
                return filters[base] != null;
              }
              const limit = meta.multiValueColumns.has(dim) ? MAX_MULTIVALUE_CARDINALITY : MAX_DIMENSION_CARDINALITY;
              return (counts[dim] || 0) <= limit || filters[dim] != null;
            })
            .map((dim) => (
            <Dimension
              key={dim}
              name={dim}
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
              whereClause={whereClause}
              urlColumns={meta.urlColumns}
              barMeasure={barMeasure}
              onAddFilter={addFilter}
              onDimValuesUpdated={handleDimValuesUpdated}
            />
          ) : (
            <Detail db={dbRef.current} whereClause={whereClause} urlColumns={meta.urlColumns} />
          )}
        </div>
      </div>
      <Footer />
    </div>
  );
}
