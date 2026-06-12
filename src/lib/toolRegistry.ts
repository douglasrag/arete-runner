import type { ComponentType } from "react";
import { Globe, ScanSearch, FileText, Mail, NotepadText, Table2, Send, FileOutput, Youtube, GraduationCap } from "lucide-react";

// Add new runnable tools here — surfaces in Settings → Tools and agent node tool picker.

export interface ToolDef {
  id: string;
  label: string;
  description: string;
  provider: string;
  /** Primary secret this tool needs. */
  secretKey?: string;
  /** Additional secrets required for the tool to actually run (beyond secretKey).
   *  e.g. email_send needs GMAIL_USER too, not just GMAIL_APP_PASSWORD. */
  extraSecretKeys?: string[];
  icon: ComponentType<{ className?: string }>;
}

/** All secret keys a tool needs to function (secretKey + extraSecretKeys). */
export function requiredSecretKeys(tool: ToolDef): string[] {
  return [tool.secretKey, ...(tool.extraSecretKeys ?? [])].filter(Boolean) as string[];
}

export const TOOL_REGISTRY: ToolDef[] = [
  {
    id: "web_search",
    label: "Web Search",
    description: "Search the web in real-time during live runs using Brave Search.",
    provider: "Brave Search API",
    secretKey: "BRAVE_API_KEY",
    icon: Globe,
  },
  {
    id: "web_scrape",
    label: "Web Scrape",
    description: "Fetch and clean text from public webpages in live runs.",
    provider: "Native fetch + HTML parsing",
    icon: ScanSearch,
  },
  {
    id: "youtube_transcript",
    label: "YouTube Transcript",
    description: "Fetch caption text + metadata for a YouTube video by URL or ID.",
    provider: "YouTube caption tracks (youtube-transcript)",
    icon: Youtube,
  },
  {
    id: "pdf_extract",
    label: "PDF Extract",
    description: "Extract text from public PDF URLs during live runs.",
    provider: "pdf.js (local parser)",
    icon: FileText,
  },
  {
    id: "arxiv_search",
    label: "arXiv Search",
    description: "Fetch recent arXiv papers (title, authors, abstract, id) as structured data, by category or keyword. Best for research-paper digests.",
    provider: "arXiv API (+ Semantic Scholar for citations)",
    icon: GraduationCap,
  },
  {
    id: "email_send",
    label: "Email Send",
    description: "Send emails during live runs via Gmail SMTP using an app password.",
    provider: "Gmail SMTP",
    secretKey: "GMAIL_APP_PASSWORD",
    extraSecretKeys: ["GMAIL_USER"],
    icon: Mail,
  },
  {
    id: "notion_write",
    label: "Notion Write",
    description: "Create a page in a Notion database from markdown content.",
    provider: "Notion API",
    secretKey: "NOTION_TOKEN",
    icon: NotepadText,
  },
  {
    id: "google_sheets",
    label: "Google Sheets",
    description: "Read from or append rows to Google Sheets during live runs.",
    provider: "Google Sheets API",
    secretKey: "GOOGLE_SERVICE_ACCOUNT_JSON",
    icon: Table2,
  },
  {
    id: "slack_send",
    label: "Slack Send",
    description: "Post messages to Slack channels in live runs.",
    provider: "Slack Web API",
    secretKey: "SLACK_BOT_TOKEN",
    icon: Send,
  },
  {
    id: "file_write",
    label: "File Write",
    description: "Write node output to a local artifact file in live runs.",
    provider: "Local filesystem",
    icon: FileOutput,
  },
];
