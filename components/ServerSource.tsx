"use client";

import React, { useEffect, useState } from "react";
import { ServerDatabase, requestSql } from "@/lib/server-database";
import { Role, fittingOrder, guessRole, rankDimensions } from "@/lib/server-schema";
import { SAMPLE_ROWS, buildSummarySql, defaultSummaryName, isQuery } from "@/lib/sql";
import type { Column, Dataset, Dialect, Measure } from "@/lib/sql";
import type { Connection } from "@/lib/sql-server";

export interface ServerForm {
  dialect: Dialect;
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  fact: string;
  summary: string;
}

export const EMPTY_SERVER_FORM: ServerForm = {
  dialect: "mysql",
  host: "localhost",
  port: "",
  user: "",
  password: "",
  database: "",
  fact: "",
  summary: "",
};

const DEFAULT_PORT: Record<Dialect, string> = { mysql: "3306", postgres: "5432" };

// The summary should be at least this many times smaller than the sample.
const MIN_SHRINK = 10;

interface Setup {
  columns: Column[];
  distinct: Record<string, number>;
  sampled: number;
  large: boolean;
  /** Dimensions that were taken out to keep the summary small. */
  removed: string[];
}

interface ServerSourceProps {
  form: ServerForm;
  onFormChange: (form: ServerForm) => void;
  onExplore: (db: ServerDatabase, title: string) => Promise<void>;
}

const shellArg = (s: string) => (/^[\w.@-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const SCRIPT_FILE = "build_summary.sql";

function runCommand(form: ServerForm) {
  const [host, user, database] = [form.host, form.user, form.database].map(shellArg);
  const port = shellArg(form.port || DEFAULT_PORT[form.dialect]);
  return form.dialect === "mysql"
    ? `mysql --protocol=TCP -h ${host} -P ${port} -u ${user} -p ${database} < ${SCRIPT_FILE}`
    : `psql -v ON_ERROR_STOP=1 -h ${host} -p ${port} -U ${user} -d ${database} -f ${SCRIPT_FILE}`;
}

export default function ServerSource({ form, onFormChange, onExplore }: ServerSourceProps) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [found, setFound] = useState<Dataset | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [roles, setRoles] = useState<Record<string, Role>>({});
  const [copied, setCopied] = useState(false);
  // null until the server says whether it allows database connections.
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let current = true;
    fetch("/api/sql")
      .then((res) => res.json())
      .then((body) => current && setEnabled(body.enabled === true))
      .catch(() => current && setEnabled(false));
    return () => {
      current = false;
    };
  }, []);

  const summary = form.summary.trim() || defaultSummaryName(form.fact);
  const connection: Connection = {
    dialect: form.dialect,
    host: form.host,
    port: Number(form.port || DEFAULT_PORT[form.dialect]),
    user: form.user,
    password: form.password,
    database: form.database,
  };

  function edit(change: Partial<ServerForm>) {
    onFormChange({ ...form, ...change });
    setFound(null);
    setSetup(null);
    setError("");
  }

  async function attempt(label: string, work: () => Promise<void>) {
    setBusy(label);
    setError("");
    try {
      await work();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  }

  async function findSummary(): Promise<Dataset | null> {
    const r = await requestSql<{ found: boolean; dimensions: Column[]; measures: Measure[] }>(connection, {
      op: "summary",
      summary,
    });
    return r.found ? { fact: form.fact, summary, dimensions: r.dimensions, measures: r.measures } : null;
  }

  async function inspect() {
    setFound(null);
    const info = await requestSql<{ columns: Column[]; distinct: Record<string, number>; sampled: number }>(connection, {
      op: "inspect",
      fact: form.fact,
    });
    const guessed: Record<string, Role> = {};
    for (const c of info.columns) guessed[c.name] = guessRole(c, info.distinct[c.name] ?? 0);

    const large = info.sampled >= SAMPLE_ROWS;
    const removed: string[] = [];
    const ranked = rankDimensions(info.columns.filter((c) => guessed[c.name] === "dimension"), info.distinct);
    if (large && ranked.length) {
      const { dimensions } = await requestSql<{ dimensions: string[] }>(connection, {
        op: "suggest",
        fact: form.fact,
        dimensions: fittingOrder(ranked, info.distinct),
        limit: info.sampled / MIN_SHRINK,
      });
      for (const d of ranked) {
        if (dimensions.includes(d.name)) continue;
        guessed[d.name] = "detail";
        removed.push(d.name);
      }
    }
    setRoles(guessed);
    setSetup({ ...info, large, removed });
  }

  function connect() {
    attempt("Connecting…", async () => {
      setSetup(null);
      // An existing summary is enough, and avoids looking at the fact table.
      const existing = await findSummary();
      if (existing) setFound(existing);
      else await inspect();
    });
  }

  function explore(dataset: Dataset) {
    const title = isQuery(form.fact) ? form.database : form.fact;
    return onExplore(new ServerDatabase(connection, dataset), title);
  }

  function exploreBuiltSummary() {
    attempt("Looking for the summary table…", async () => {
      const built = await findSummary();
      if (!built) throw new Error(`There is no table ${summary} yet. Run the SQL first, or wait for it to finish.`);
      await explore(built);
    });
  }

  const dimensions = setup
    ? rankDimensions(setup.columns.filter((c) => roles[c.name] === "dimension"), setup.distinct)
    : [];
  const measures: Measure[] = [];
  for (const c of setup?.columns ?? []) {
    const role = roles[c.name];
    if (role === "SUM" || role === "AVG") measures.push({ name: c.name, agg: role, kind: c.kind });
  }

  let script = "";
  let scriptError = "";
  if (setup?.large) {
    try {
      script = buildSummarySql(form.dialect, form.fact, summary, dimensions, measures);
    } catch (err: unknown) {
      scriptError = err instanceof Error ? err.message : String(err);
    }
  }

  function downloadScript() {
    const url = URL.createObjectURL(new Blob([script], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = SCRIPT_FILE;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (enabled === null) return null;
  if (!enabled) {
    return (
      <div className="dsr-card">
        <h3>From a MySQL or Postgres database</h3>
        <p className="server-hint">
          This works only when Breakdown runs on your own computer, so your password and data stay there. Get the{" "}
          <a href="https://github.com/johndimm/breakdown#getting-started" target="_blank" rel="noopener noreferrer">
            source
          </a>
          , run <code>npm run dev</code>, and open <code>http://localhost:3000</code>.
        </p>
      </div>
    );
  }

  const ready = form.host && form.user && form.database && form.fact.trim();

  return (
    <div className="dsr-card">
      <h3>From a MySQL or Postgres database</h3>
      <p className="server-hint">Breakdown runs SQL on your database without copying the table. A user with only SELECT permission is enough, and safest.</p>
      <fieldset className="mysql-form" disabled={!!busy}>
        <div className="mysql-row">
          <select aria-label="Database type" value={form.dialect} onChange={(e) => edit({ dialect: e.target.value as Dialect, port: "" })}>
            <option value="mysql">MySQL</option>
            <option value="postgres">Postgres</option>
          </select>
          <input type="text" placeholder="Host" value={form.host} onChange={(e) => edit({ host: e.target.value })} />
          <input
            type="text"
            placeholder={DEFAULT_PORT[form.dialect]}
            aria-label="Port"
            value={form.port}
            onChange={(e) => edit({ port: e.target.value })}
            style={{ width: 70 }}
          />
        </div>
        <div className="mysql-row">
          <input type="text" placeholder="User" value={form.user} onChange={(e) => edit({ user: e.target.value })} />
          <input type="password" placeholder="Password" value={form.password} onChange={(e) => edit({ password: e.target.value })} />
        </div>
        <input type="text" placeholder="Database" value={form.database} onChange={(e) => edit({ database: e.target.value })} />
        <textarea placeholder="Fact table, or a SELECT query" value={form.fact} onChange={(e) => edit({ fact: e.target.value })} rows={2} />
        <input
          type="text"
          aria-label="Summary table"
          placeholder={form.fact.trim() ? `Summary table: ${defaultSummaryName(form.fact)}` : "Summary table (optional)"}
          value={form.summary}
          onChange={(e) => edit({ summary: e.target.value })}
        />
        <button className="connect-btn" disabled={!ready} onClick={connect}>
          Connect
        </button>
      </fieldset>

      {busy && <p className="server-hint" role="status">{busy}</p>}
      {error && <p className="server-error" role="alert">{error}</p>}

      {found && (
        <div className="server-setup">
          <p>
            Found the summary table <code>{summary}</code>: {found.dimensions.length} dimensions, {found.measures.length} measures.
          </p>
          <button className="connect-btn" disabled={!!busy} onClick={() => attempt("Loading…", () => explore(found))}>
            Explore
          </button>{" "}
          <button className="dsr-btn" disabled={!!busy} onClick={() => attempt("Reading the fact table…", inspect)}>
            Show SQL to rebuild it
          </button>
        </div>
      )}

      {setup && (
        <div className="server-setup">
          <p>
            {setup.large
              ? `This is a large table, so it needs a summary table. The value counts below come from its first ${setup.sampled.toLocaleString()} rows, so they can be too low if the table is sorted.`
              : `${setup.sampled.toLocaleString()} rows. That is small enough to query directly, so no summary table is needed.`}
          </p>
          {setup.removed.length > 0 && (
            <p>
              Left out to keep the summary small: <b>{setup.removed.join(", ")}</b>. You can add them back below, at the cost
              of a bigger summary.
            </p>
          )}
          <div className="server-columns">
            <table>
              <thead>
                <tr>
                  <th>Column</th>
                  <th>Values</th>
                  <th>Use as</th>
                </tr>
              </thead>
              <tbody>
                {setup.columns.map((c) => (
                  <tr key={c.name}>
                    <td>{c.name}</td>
                    <td className="server-number">{setup.distinct[c.name]?.toLocaleString()}</td>
                    <td>
                      <select
                        aria-label={`Use ${c.name} as`}
                        value={roles[c.name]}
                        onChange={(e) => {
                          setRoles({ ...roles, [c.name]: e.target.value as Role });
                          setCopied(false);
                        }}
                      >
                        {c.kind !== "other" && <option value="dimension">dimension</option>}
                        {["number", "integer", "inexact"].includes(c.kind) && <option value="SUM">sum</option>}
                        {["number", "integer", "inexact"].includes(c.kind) && <option value="AVG">average</option>}
                        <option value="detail">detail only</option>
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {scriptError && <p className="server-error">{scriptError}</p>}
          {script && (
            <>
              <h4>1. Build the summary table</h4>
              <p className="server-hint">Run this yourself. It can take a long time, and this page does not need to stay open.</p>
              <pre className="server-sql">{script}</pre>
              <button className="dsr-btn" onClick={() => navigator.clipboard.writeText(script).then(() => setCopied(true), () => setError("Could not copy. Select the SQL and copy it."))}>
                {copied ? "Copied" : "Copy SQL"}
              </button>{" "}
              <button className="dsr-btn" onClick={downloadScript}>
                Download {SCRIPT_FILE}
              </button>
              <pre className="server-sql server-command">{runCommand(form)}</pre>
              <h4>2. When it has finished</h4>
              <button className="connect-btn" disabled={!!busy} onClick={exploreBuiltSummary}>
                Explore the summary
              </button>{" "}
            </>
          )}
          {dimensions.length > 0 && (
            <button
              className={setup.large ? "dsr-btn" : "connect-btn"}
              disabled={!!busy}
              onClick={() => attempt("Loading…", () => explore({ fact: form.fact, summary: null, dimensions, measures }))}
            >
              {setup.large ? "Explore without a summary (slow)" : "Explore"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
