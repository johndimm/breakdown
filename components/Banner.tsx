"use client";

import React from "react";

interface BannerProps {
  title: string;
  description: string;
  searchText: string;
  onSearchChange: (text: string) => void;
  onSearch: () => void;
  showSummary: boolean;
  onToggleSummary: () => void;
  onGoHome: () => void;
  onGoExplore: () => void;
  onOpenSettings: () => void;
  hasData: boolean;
  page: "import" | "settings" | "explore";
  hideImport?: boolean;
}

export default function Banner({
  title,
  description,
  searchText,
  onSearchChange,
  onSearch,
  showSummary,
  onToggleSummary,
  onGoHome,
  onGoExplore,
  onOpenSettings,
  hasData,
  page,
  hideImport,
}: BannerProps) {
  function handleKeyPress(e: React.KeyboardEvent) {
    if (e.key === "Enter") onSearch();
  }

  const buttonText = showSummary ? "Detail" : "Summary";

  return (
    <div className="banner">
      <div className="banner-left">
        <div className="title-div">
          <span className="app-title">{title || "Breakdown"}</span>
        </div>
        {description && (
          <div className="subtitle-div">{description}</div>
        )}
      </div>
      {page === "explore" && (
        <div className="banner-right">
          <label>
            Search:{" "}
            <input
              type="text"
              value={searchText}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={handleKeyPress}
            />
          </label>
          <button onClick={onSearch}>&#x1F50D;</button>
          <button onClick={onToggleSummary}>show {buttonText}</button>
        </div>
      )}
      <div className="banner-nav">
        {hasData && (
          <a
            href="#"
            className={`nav-link ${page === "explore" ? "nav-active" : ""}`}
            onClick={(e) => { e.preventDefault(); onGoExplore(); }}
          >
            Explore
          </a>
        )}
        {hasData && (
          <a
            href="#"
            className={`nav-link ${page === "settings" ? "nav-active" : ""}`}
            onClick={(e) => { e.preventDefault(); onOpenSettings(); }}
          >
            Schema
          </a>
        )}
        {!hideImport && (
          <a
            href="#"
            className={`nav-link ${page === "import" ? "nav-active" : ""}`}
            onClick={(e) => { e.preventDefault(); onGoHome(); }}
          >
            Open
          </a>
        )}
      </div>
    </div>
  );
}
