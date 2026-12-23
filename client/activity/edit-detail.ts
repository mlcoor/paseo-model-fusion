import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { isZhLocale, type AppLocale } from "../../shared/locale.ts";

export type EditLineKind = "add" | "remove" | "context" | "hunk" | "meta";

export interface EditLine {
  kind: EditLineKind;
  prefix: "+" | "-" | " " | "" | "\\";
  text: string;
}

export interface ActivityEditFile {
  filePath: string;
  lines: readonly EditLine[];
  additions: number;
  deletions: number;
  truncated: boolean;
}

export type ActivityEditSource = "unifiedDiff" | "replacement" | "write" | "none";

export interface ActivityEditDetail {
  files: readonly ActivityEditFile[];
  source: ActivityEditSource;
  missingContent: boolean;
  truncated: boolean;
}

const TRUNCATED_PATTERN = /\[truncated[^\]]*\]/i;
const UNLABELED_FILE = "未标注文件";
const DIFF_META_PREFIXES = [
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "rename from ",
  "rename to ",
  "Binary files ",
];

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = normalizeNewlines(text).split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function cleanDiffPath(raw: string): string {
  const withoutTimestamp = raw.split("\t")[0]?.trim() ?? "";
  if (withoutTimestamp.length === 0) return "";
  const withoutPrefix = withoutTimestamp.replace(/^[ab]\//, "");
  return withoutPrefix;
}

function parseDiffGitPath(line: string): string | undefined {
  const index = line.lastIndexOf(" b/");
  if (index < 0) return undefined;
  const path = cleanDiffPath(line.slice(index + 1));
  return path.length > 0 ? path : undefined;
}

function isTruncated(text: string | undefined): boolean {
  return text !== undefined && TRUNCATED_PATTERN.test(text);
}

function countLines(lines: readonly EditLine[], kind: EditLineKind): number {
  let count = 0;
  for (const line of lines) {
    if (line.kind === kind) count += 1;
  }
  return count;
}

function toFile(
  filePath: string,
  lines: readonly EditLine[],
  truncated: boolean,
): ActivityEditFile {
  return {
    filePath: filePath.trim().length > 0 ? filePath.trim() : UNLABELED_FILE,
    lines,
    additions: countLines(lines, "add"),
    deletions: countLines(lines, "remove"),
    truncated,
  };
}

interface RawDiffSection {
  filePath: string;
  lines: EditLine[];
}

function parseUnifiedDiffSections(diff: string, fallbackPath: string): RawDiffSection[] {
  const sections: RawDiffSection[] = [];
  let current: RawDiffSection | undefined;
  let minusPath: string | undefined;
  let expectingPlusHeader = false;

  const startSection = (filePath: string): RawDiffSection => {
    const section: RawDiffSection = { filePath, lines: [] };
    sections.push(section);
    current = section;
    return section;
  };

  const ensureSection = (): RawDiffSection => current ?? startSection(fallbackPath);

  const rawLines = normalizeNewlines(diff).split("\n");
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith("diff --git ")) {
      startSection(parseDiffGitPath(line) ?? fallbackPath);
      minusPath = undefined;
      expectingPlusHeader = false;
      continue;
    }
    // 内容行本身可能以 "-- " 开头，只有紧跟 "+++ " 的 "--- " 才是文件头。
    if (line.startsWith("--- ") && (rawLines[index + 1] ?? "").startsWith("+++ ")) {
      const path = cleanDiffPath(line.slice(4));
      if (current !== undefined && current.lines.length > 0) {
        startSection(path.length > 0 && path !== "/dev/null" ? path : fallbackPath);
      } else {
        const section = ensureSection();
        if (path.length > 0 && path !== "/dev/null" && section.filePath === fallbackPath) {
          section.filePath = path;
        }
      }
      minusPath = path.length > 0 && path !== "/dev/null" ? path : undefined;
      expectingPlusHeader = true;
      continue;
    }
    if (expectingPlusHeader && line.startsWith("+++ ")) {
      const path = cleanDiffPath(line.slice(4));
      const section = ensureSection();
      if (path.length > 0 && path !== "/dev/null") section.filePath = path;
      else if (minusPath !== undefined) section.filePath = minusPath;
      minusPath = undefined;
      expectingPlusHeader = false;
      continue;
    }
    expectingPlusHeader = false;
    if (line.startsWith("@@")) {
      ensureSection().lines.push({ kind: "hunk", prefix: "", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      ensureSection().lines.push({ kind: "add", prefix: "+", text: line.slice(1) });
      continue;
    }
    if (line.startsWith("-")) {
      ensureSection().lines.push({ kind: "remove", prefix: "-", text: line.slice(1) });
      continue;
    }
    if (line.startsWith("\\")) {
      ensureSection().lines.push({ kind: "meta", prefix: "\\", text: line.slice(1) });
      continue;
    }
    if (DIFF_META_PREFIXES.some((prefix) => line.startsWith(prefix))) continue;
    if (line.startsWith(" ")) {
      ensureSection().lines.push({ kind: "context", prefix: " ", text: line.slice(1) });
      continue;
    }
    if (line.length === 0) continue;
    ensureSection().lines.push({ kind: "context", prefix: " ", text: line });
  }

  return sections.filter((section) => section.lines.length > 0 || section.filePath.length > 0);
}

function buildReplacementLines(oldText: string, newText: string): EditLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const lines: EditLine[] = [];
  const contextStart = Math.max(0, prefix - 2);
  for (let index = contextStart; index < prefix; index += 1) {
    lines.push({ kind: "context", prefix: " ", text: oldLines[index] ?? "" });
  }
  for (let index = prefix; index < oldLines.length - suffix; index += 1) {
    lines.push({ kind: "remove", prefix: "-", text: oldLines[index] ?? "" });
  }
  for (let index = prefix; index < newLines.length - suffix; index += 1) {
    lines.push({ kind: "add", prefix: "+", text: newLines[index] ?? "" });
  }
  const contextEnd = Math.min(oldLines.length, oldLines.length - suffix + 2);
  for (let index = oldLines.length - suffix; index < contextEnd; index += 1) {
    lines.push({ kind: "context", prefix: " ", text: oldLines[index] ?? "" });
  }
  return lines;
}

function buildEditDetail(
  detail: Extract<ToolCallTimelineItem["detail"], { type: "edit" }>,
): ActivityEditDetail {
  const fallbackPath = detail.filePath?.trim() ?? "";
  const unifiedDiff = detail.unifiedDiff ?? "";
  const oldText = detail.oldString ?? "";
  const newText = detail.newString ?? "";
  const truncated =
    isTruncated(detail.unifiedDiff) || isTruncated(detail.oldString) || isTruncated(detail.newString);

  if (unifiedDiff.trim().length > 0) {
    const sections = parseUnifiedDiffSections(unifiedDiff, fallbackPath);
    const files = sections.map((section) =>
      toFile(section.filePath, section.lines, isTruncated(unifiedDiff)),
    );
    if (files.length > 0) {
      return {
        files,
        source: "unifiedDiff",
        missingContent: false,
        truncated,
      };
    }
  }

  const hasReplacement =
    detail.oldString !== undefined || detail.newString !== undefined;
  // 已截断的整文件 oldString/newString 无法还原真实边界，继续对比会把截断尾巴误判为删除。
  if (hasReplacement && !truncated && (oldText.length > 0 || newText.length > 0)) {
    const built = buildReplacementLines(oldText, newText);
    if (built.some((line) => line.kind === "add" || line.kind === "remove")) {
      return {
        files: [toFile(fallbackPath, built, truncated)],
        source: "replacement",
        missingContent: false,
        truncated,
      };
    }
    // oldString 与 newString 相同说明宿主确实给出了一次无增删的编辑，不算缺数据。
    return {
      files: [toFile(fallbackPath, [], truncated)],
      source: "replacement",
      missingContent: false,
      truncated,
    };
  }

  return {
    files: [toFile(fallbackPath, [], truncated)],
    source: "none",
    missingContent: true,
    truncated,
  };
}

// 截断的整文件替换缺少真实 oldString/newString 边界；明确提示缺内容，不伪造差异。
const TRUNCATED_REPLACEMENT_HINT = "该编辑的完整文件内容已截断，无法还原本次精确增删行。";

function buildWriteDetail(
  detail: Extract<ToolCallTimelineItem["detail"], { type: "write" }>,
): ActivityEditDetail {
  const filePath = detail.filePath?.trim() ?? "";
  if (detail.content === undefined) {
    return {
      files: [toFile(filePath, [], false)],
      source: "none",
      missingContent: true,
      truncated: false,
    };
  }
  const truncated = isTruncated(detail.content);
  const lines: EditLine[] = splitLines(detail.content).map((text) => ({
    kind: "add",
    prefix: "+",
    text,
  }));
  return {
    files: [toFile(filePath, lines, truncated)],
    source: "write",
    missingContent: false,
    truncated,
  };
}

export function buildActivityEditDetail(
  item: ToolCallTimelineItem,
): ActivityEditDetail | undefined {
  if (item.detail.type === "edit") return buildEditDetail(item.detail);
  if (item.detail.type === "write") return buildWriteDetail(item.detail);
  return undefined;
}

export function activityEditEqual(
  left: ActivityEditDetail | undefined,
  right: ActivityEditDetail | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (
    left.source !== right.source ||
    left.missingContent !== right.missingContent ||
    left.truncated !== right.truncated ||
    left.files.length !== right.files.length
  ) {
    return false;
  }
  for (let fileIndex = 0; fileIndex < left.files.length; fileIndex += 1) {
    const leftFile = left.files[fileIndex];
    const rightFile = right.files[fileIndex];
    if (leftFile === undefined || rightFile === undefined) return false;
    if (
      leftFile.filePath !== rightFile.filePath ||
      leftFile.additions !== rightFile.additions ||
      leftFile.deletions !== rightFile.deletions ||
      leftFile.truncated !== rightFile.truncated ||
      leftFile.lines.length !== rightFile.lines.length
    ) {
      return false;
    }
    for (let lineIndex = 0; lineIndex < leftFile.lines.length; lineIndex += 1) {
      const leftLine = leftFile.lines[lineIndex];
      const rightLine = rightFile.lines[lineIndex];
      if (leftLine === undefined || rightLine === undefined) return false;
      if (
        leftLine.kind !== rightLine.kind ||
        leftLine.prefix !== rightLine.prefix ||
        leftLine.text !== rightLine.text
      ) {
        return false;
      }
    }
  }
  return true;
}

export function formatEditLine(line: EditLine): string {
  if (line.kind === "hunk") return line.text;
  if (line.kind === "meta") return `\\${line.text}`;
  return `${line.prefix}${line.text}`;
}

export function formatActivityEditCopy(
  detail: ActivityEditDetail,
  locale: AppLocale = "zh-CN",
): string {
  const filePrefix = isZhLocale(locale) ? "文件：" : "File: ";
  const blocks: string[] = [];
  for (const file of detail.files) {
    const lines = [`${filePrefix}${file.filePath}`, ...file.lines.map(formatEditLine)];
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n").trim();
}

export function formatEditChangeSummary(
  detail: ActivityEditDetail,
  locale: AppLocale = "zh-CN",
): string {
  const stats = summarizeActivityEdit(detail);
  const parts: string[] = [];
  if (stats.fileCount > 1) {
    parts.push(isZhLocale(locale) ? `${stats.fileCount} 个文件` : `${stats.fileCount} files`);
  }
  parts.push(`+${stats.additions}`);
  parts.push(`-${stats.deletions}`);
  return parts.join(" · ");
}

export function formatFileChangeSummary(
  file: ActivityEditFile,
  locale: AppLocale = "zh-CN",
): string {
  const parts = [`+${file.additions}`, `-${file.deletions}`];
  if (file.truncated) parts.push(isZhLocale(locale) ? "内容已截断" : "Truncated");
  return parts.join(" · ");
}

export interface ActivityEditStats {
  fileCount: number;
  additions: number;
  deletions: number;
}

export function summarizeActivityEdit(detail: ActivityEditDetail): ActivityEditStats {
  let additions = 0;
  let deletions = 0;
  for (const file of detail.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { fileCount: detail.files.length, additions, deletions };
}

export function activityEditMissingHint(
  detail: ActivityEditDetail,
  locale: AppLocale = "zh-CN",
): string {
  if (detail.source === "none") {
    if (detail.truncated) {
      return isZhLocale(locale)
        ? TRUNCATED_REPLACEMENT_HINT
        : "The full file content for this edit was truncated, so exact added/removed lines cannot be reconstructed.";
    }
    return isZhLocale(locale)
      ? "该编辑事件未包含增删内容（宿主未提供 oldString/newString/unifiedDiff）。"
      : "This edit event contains no diff payload (the host did not provide oldString/newString/unifiedDiff).";
  }
  return isZhLocale(locale)
    ? "本次编辑没有可显示的增删行。"
    : "No added or removed lines to display for this edit.";
}
