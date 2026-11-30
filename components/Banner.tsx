"use client";

interface BannerProps {
  title: string;
  description: string;
  searchText: string;
  onSearchChange: (text: string) => void;
  onSearch: () => void;
  showSummary: boolean;
  onToggleSummary: () => void;
  onOpenSettings: () => void;
}

export default function Banner({
  title,
  description,
  searchText,
  onSearchChange,
  onSearch,
  showSummary,
  onToggleSummary,
  onOpenSettings,
}: BannerProps) {
  function handleKeyPress(e: React.KeyboardEvent) {
    if (e.key === "Enter") onSearch();
  }

  const buttonText = showSummary ? "Detail" : "Summary";

  return (
    <div className="banner">
      <div className="banner-left">
        <div className="title-div">
          <a href="/" className="home-link">{title}</a>
          <a href="https://johndimm.org" className="author-link">johndimm.org</a>
        </div>
        {description && (
          <div className="subtitle-div">
            <a href="#" className="settings-link" onClick={(e) => { e.preventDefault(); onOpenSettings(); }}>
              {description} &#x2699;
            </a>
          </div>
        )}
      </div>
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
    </div>
  );
}
