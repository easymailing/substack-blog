#!/usr/bin/env bun
/**
 * Substack CLI - Create drafts via unofficial API
 *
 * Commands:
 *   create  - Create a new draft
 *   drafts  - List existing drafts
 *
 * Usage:
 *   npx bun substack.ts create --title "Title" --file article.md
 *   npx bun substack.ts drafts
 *
 * Cookies are automatically extracted from Safari/Chrome/Firefox.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { getCookies } from '@steipete/sweet-cookie';

// Get script directory for config files
const SCRIPT_DIR = dirname(new URL(import.meta.url).pathname);
const ROOT_DIR = join(SCRIPT_DIR, '..');

// Cookie names needed for Substack
// Note: 'sid' may not be present in all cases, only substack.sid and substack.lli are strictly required
const SUBSTACK_COOKIE_NAMES = ['sid', 'substack.sid', 'substack.lli', 'connect.sid', 'substack.authcomplete'] as const;
const SUBSTACK_URL = 'https://substack.com/';
const SUBSTACK_ORIGINS = ['https://substack.com/', 'https://sergiolabs.substack.com/'];

// Load configuration
function loadConfig(): { obsidian_vault_path: string; substack_publication_url: string; user_id: string } {
  const configPath = join(ROOT_DIR, '.blog-config.json');
  if (!existsSync(configPath)) {
    console.error('Error: .blog-config.json not found');
    console.error('Create it with: obsidian_vault_path, substack_publication_url, user_id');
    process.exit(1);
  }
  return JSON.parse(readFileSync(configPath, 'utf-8'));
}

interface SubstackCookies {
  sid: string | null;
  substackSid: string | null;
  substackLli: string | null;
  source: string | null;
}

// Extract cookies from browser
async function extractCookiesFromBrowser(): Promise<SubstackCookies> {
  const result: SubstackCookies = {
    sid: null,
    substackSid: null,
    substackLli: null,
    source: null
  };

  const browsers: Array<'safari' | 'chrome' | 'firefox'> = ['safari', 'chrome', 'firefox'];

  // Try different Chrome profiles
  const chromeProfiles = [undefined, 'Default', 'Profile 1'];

  for (const browser of browsers) {
    const profilesToTry = browser === 'chrome' ? chromeProfiles : [undefined];

    for (const profile of profilesToTry) {
      const profileLabel = profile ? ` (${profile})` : '';
      try {
        const { cookies } = await getCookies({
          url: SUBSTACK_URL,
          origins: SUBSTACK_ORIGINS,
          names: [...SUBSTACK_COOKIE_NAMES],
          browsers: [browser],
          mode: 'merge',
          timeoutMs: 30000,
          ...(browser === 'chrome' && profile ? { chromeProfile: profile } : {})
        });

        for (const cookie of cookies) {
          if (cookie.name === 'sid' && cookie.value) {
            result.sid = cookie.value;
          } else if (cookie.name === 'substack.sid' && cookie.value) {
            result.substackSid = cookie.value;
          } else if (cookie.name === 'substack.lli' && cookie.value) {
            result.substackLli = cookie.value;
          }
        }

        // substack.sid and substack.lli are required, sid is optional
        if (result.substackSid && result.substackLli) {
          result.source = browser.charAt(0).toUpperCase() + browser.slice(1) + profileLabel;
          return result;
        }
      } catch {
        // Continue to next browser/profile
      }
    }
  }

  return result;
}

// Load cookies from .env file as fallback
function loadEnvCookies(): SubstackCookies | null {
  const envPath = join(ROOT_DIR, '.env');
  if (!existsSync(envPath)) {
    return null;
  }

  const envContent = readFileSync(envPath, 'utf-8');
  const env: Record<string, string> = {};

  for (const line of envContent.split('\n')) {
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      env[key.trim()] = valueParts.join('=').trim();
    }
  }

  // substack.sid and substack.lli are required, sid is optional
  if (env.SUBSTACK_SID && env.SUBSTACK_LLI) {
    return {
      sid: env.SID || null,
      substackSid: env.SUBSTACK_SID,
      substackLli: env.SUBSTACK_LLI,
      source: '.env file'
    };
  }

  return null;
}

// Resolve cookies: browser first, then .env fallback
async function resolveCookies(): Promise<SubstackCookies> {
  // Try browser extraction first
  const browserCookies = await extractCookiesFromBrowser();

  // substack.sid and substack.lli are required, sid is optional
  if (browserCookies.substackSid && browserCookies.substackLli) {
    return browserCookies;
  }

  // Fallback to .env
  const envCookies = loadEnvCookies();

  if (envCookies) {
    return envCookies;
  }

  console.error('Error: Could not find Substack cookies.');
  console.error('');
  console.error('To fix this:');
  console.error('1. Log into substack.com in Safari, Chrome, or Firefox');
  console.error('2. Or create .env file with SUBSTACK_SID, SUBSTACK_LLI');
  process.exit(1);
}

// Create HTTP headers with cookies
function createHeaders(cookies: SubstackCookies, pubUrl: string): HeadersInit {
  const cookieParts = [];
  if (cookies.sid) cookieParts.push(`sid=${cookies.sid}`);
  if (cookies.substackSid) cookieParts.push(`substack.sid=${cookies.substackSid}`);
  if (cookies.substackLli) cookieParts.push(`substack.lli=${cookies.substackLli}`);

  return {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    'Referer': pubUrl,
    'Content-Type': 'application/json',
    'Cookie': cookieParts.join('; ')
  };
}

// Convert markdown to Substack JSON content
function markdownToSubstackJson(markdown: string): { type: string; content: unknown[] } {
  const lines = markdown.split('\n');
  const content: unknown[] = [];
  let inCodeBlock = false;
  let codeBlockLang = '';
  let codeBlockContent = '';
  let inList = false;
  let listType: 'bullet' | 'ordered' = 'bullet';
  let listItems: unknown[] = [];

  // Skip frontmatter
  let i = 0;
  if (lines[0]?.trim() === '---') {
    i = 1;
    while (i < lines.length && lines[i]?.trim() !== '---') {
      i++;
    }
    i++; // Skip closing ---
  }

  function parseInlineFormatting(text: string): unknown[] {
    const elements: unknown[] = [];
    let currentPos = 0;

    // Combined regex for all inline formatting
    const patterns = [
      { regex: /\*\*(.+?)\*\*/g, type: 'strong' },
      { regex: /\*(.+?)\*/g, type: 'em' },
      { regex: /`(.+?)`/g, type: 'code' },
      { regex: /~~(.+?)~~/g, type: 'strikethrough' },
      { regex: /\[([^\]]+)\]\(([^)]+)\)/g, type: 'link' }
    ];

    interface Match {
      start: number;
      end: number;
      type: string;
      text: string;
      url?: string;
    }

    const matches: Match[] = [];

    for (const { regex, type } of patterns) {
      let match;
      const r = new RegExp(regex.source, regex.flags);
      while ((match = r.exec(text)) !== null) {
        if (type === 'link') {
          matches.push({
            start: match.index,
            end: match.index + match[0].length,
            type,
            text: match[1],
            url: match[2]
          });
        } else {
          matches.push({
            start: match.index,
            end: match.index + match[0].length,
            type,
            text: match[1]
          });
        }
      }
    }

    // Sort by position
    matches.sort((a, b) => a.start - b.start);

    // Filter overlapping matches (keep first)
    const filteredMatches: Match[] = [];
    let lastEnd = 0;
    for (const m of matches) {
      if (m.start >= lastEnd) {
        filteredMatches.push(m);
        lastEnd = m.end;
      }
    }

    for (const m of filteredMatches) {
      // Add text before match
      if (m.start > currentPos) {
        const plainText = text.slice(currentPos, m.start);
        if (plainText) {
          elements.push({ type: 'text', text: plainText });
        }
      }

      // Add formatted text
      if (m.type === 'link') {
        elements.push({
          type: 'text',
          text: m.text,
          marks: [{
            type: 'link',
            attrs: {
              href: m.url,
              target: '_blank',
              rel: 'noopener noreferrer nofollow',
              class: null
            }
          }]
        });
      } else {
        elements.push({
          type: 'text',
          text: m.text,
          marks: [{ type: m.type }]
        });
      }

      currentPos = m.end;
    }

    // Add remaining text
    if (currentPos < text.length) {
      const remaining = text.slice(currentPos);
      if (remaining) {
        elements.push({ type: 'text', text: remaining });
      }
    }

    // If no formatting found, return simple text
    if (elements.length === 0 && text) {
      elements.push({ type: 'text', text });
    }

    return elements.filter(el => (el as { text?: string }).text?.trim() !== '');
  }

  function flushList() {
    if (listItems.length > 0) {
      content.push({
        type: listType === 'bullet' ? 'bullet_list' : 'ordered_list',
        ...(listType === 'ordered' ? { attrs: { start: 1, order: 1 } } : {}),
        content: listItems
      });
      listItems = [];
      inList = false;
    }
  }

  for (; i < lines.length; i++) {
    const line = lines[i];

    // Code block handling
    if (line.startsWith('```')) {
      if (inCodeBlock) {
        // End code block
        content.push({
          type: 'code_block',
          attrs: { language: codeBlockLang || null },
          content: codeBlockContent ? [{ type: 'text', text: codeBlockContent.trimEnd() }] : []
        });
        inCodeBlock = false;
        codeBlockLang = '';
        codeBlockContent = '';
      } else {
        // Start code block
        flushList();
        inCodeBlock = true;
        codeBlockLang = line.slice(3).trim();
      }
      continue;
    }

    if (inCodeBlock) {
      codeBlockContent += (codeBlockContent ? '\n' : '') + line;
      continue;
    }

    // Horizontal rule
    if (line.trim() === '---' || line.trim() === '***' || line.trim() === '___') {
      flushList();
      content.push({ type: 'horizontal_rule' });
      continue;
    }

    // Headers
    const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headerMatch) {
      flushList();
      const level = headerMatch[1].length;
      content.push({
        type: 'heading',
        attrs: { level },
        content: [{ type: 'text', text: headerMatch[2] }]
      });
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      flushList();
      const quoteText = line.slice(2);
      content.push({
        type: 'blockquote',
        content: [{
          type: 'paragraph',
          content: parseInlineFormatting(quoteText)
        }]
      });
      continue;
    }

    // Unordered list
    const bulletMatch = line.match(/^[\s]*[-*+]\s+(.+)$/);
    if (bulletMatch) {
      if (!inList || listType !== 'bullet') {
        flushList();
        inList = true;
        listType = 'bullet';
      }
      listItems.push({
        type: 'list_item',
        content: [{
          type: 'paragraph',
          content: parseInlineFormatting(bulletMatch[1])
        }]
      });
      continue;
    }

    // Ordered list
    const orderedMatch = line.match(/^[\s]*\d+\.\s+(.+)$/);
    if (orderedMatch) {
      if (!inList || listType !== 'ordered') {
        flushList();
        inList = true;
        listType = 'ordered';
      }
      listItems.push({
        type: 'list_item',
        content: [{
          type: 'paragraph',
          content: parseInlineFormatting(orderedMatch[1])
        }]
      });
      continue;
    }

    // Empty line
    if (line.trim() === '') {
      flushList();
      continue;
    }

    // Regular paragraph
    flushList();
    const inlineContent = parseInlineFormatting(line);
    if (inlineContent.length > 0) {
      content.push({
        type: 'paragraph',
        content: inlineContent
      });
    }
  }

  // Flush any remaining list
  flushList();

  return { type: 'doc', content };
}

// Get existing drafts
async function getDrafts(headers: HeadersInit, pubUrl: string): Promise<unknown[]> {
  const response = await fetch(`${pubUrl}/api/v1/drafts`, { headers });

  if (!response.ok) {
    throw new Error(`Failed to get drafts: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

// Create a new draft
async function createDraft(
  headers: HeadersInit,
  pubUrl: string,
  title: string,
  subtitle: string,
  contentJson: ReturnType<typeof markdownToSubstackJson>
): Promise<{ id: string; draft_title: string }> {
  // Get existing drafts for reference
  const drafts = await getDrafts(headers, pubUrl) as Array<{ id: string; is_published?: boolean; postBylines?: Array<{ user_id: string; is_guest?: boolean }> }>;

  // Find an unpublished draft as reference
  const referenceDraft = drafts.find(d => !d.is_published);

  if (!referenceDraft) {
    throw new Error('No unpublished draft found for reference. Create one manually in Substack first.');
  }

  // Get full reference draft
  const refResponse = await fetch(`${pubUrl}/api/v1/drafts/${referenceDraft.id}`, { headers });
  if (!refResponse.ok) {
    throw new Error(`Failed to get reference draft: ${refResponse.status}`);
  }

  const refDraft = await refResponse.json() as Record<string, unknown>;

  // Create new draft data
  const draftData = { ...refDraft };

  // Remove fields that shouldn't be copied
  const removeFields = ['id', 'uuid', 'created_at', 'updated_at', 'slug', 'draft_created_at', 'draft_updated_at'];
  for (const field of removeFields) {
    delete draftData[field];
  }

  // Set our values
  draftData.draft_title = title;
  draftData.draft_subtitle = subtitle || null;
  draftData.draft_body = JSON.stringify(contentJson);
  draftData.should_send_email = true;
  draftData.section_chosen = false;
  draftData.subscriber_set_id = 1;

  // Fix bylines (id must equal user_id)
  const refBylines = refDraft.postBylines as Array<{ user_id: string; is_guest?: boolean }> | undefined;
  if (refBylines) {
    draftData.draft_bylines = refBylines.map(byline => ({
      user_id: byline.user_id,
      is_draft: true,
      is_guest: byline.is_guest || false,
      id: byline.user_id // Key fix: id = user_id
    }));
  }

  // Create the draft
  const response = await fetch(`${pubUrl}/api/v1/drafts`, {
    method: 'POST',
    headers,
    body: JSON.stringify(draftData)
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to create draft: ${response.status} - ${errorText}`);
  }

  return response.json();
}

// CLI
async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === '--help' || command === '-h') {
    console.log(`
Substack CLI

Commands:
  create    Create a new draft
  drafts    List existing drafts

Usage:
  npx bun substack.ts create --title "Title" --file article.md
  npx bun substack.ts create --title "Title" --subtitle "Subtitle" --file article.md
  npx bun substack.ts drafts

Options:
  --title     Draft title (required for create)
  --subtitle  Draft subtitle (optional)
  --file      Path to markdown file (required for create)
`);
    process.exit(0);
  }

  const config = loadConfig();
  const cookies = await resolveCookies();
  const headers = createHeaders(cookies, config.substack_publication_url);

  if (command === 'drafts') {
    console.log('Fetching drafts...\n');
    const drafts = await getDrafts(headers, config.substack_publication_url) as Array<{
      id: string;
      draft_title?: string;
      is_published?: boolean;
      draft_created_at?: string;
    }>;

    const unpublished = drafts.filter(d => !d.is_published);

    if (unpublished.length === 0) {
      console.log('No unpublished drafts found.');
      return;
    }

    console.log(`Found ${unpublished.length} unpublished draft(s):\n`);

    for (const draft of unpublished) {
      console.log(`ID: ${draft.id}`);
      console.log(`Title: ${draft.draft_title || 'Untitled'}`);
      console.log(`Created: ${draft.draft_created_at || 'Unknown'}`);
      console.log(`URL: ${config.substack_publication_url}/publish/post/${draft.id}`);
      console.log('---');
    }
    return;
  }

  if (command === 'create') {
    // Parse arguments
    const getArg = (name: string): string | undefined => {
      const idx = args.indexOf(`--${name}`);
      return idx !== -1 ? args[idx + 1] : undefined;
    };

    const title = getArg('title');
    const subtitle = getArg('subtitle') || '';
    const filePath = getArg('file');

    if (!title) {
      console.error('Error: --title is required');
      process.exit(1);
    }

    if (!filePath) {
      console.error('Error: --file is required');
      process.exit(1);
    }

    if (!existsSync(filePath)) {
      console.error(`Error: File not found: ${filePath}`);
      process.exit(1);
    }

    console.log(`Creating draft: "${title}"`);
    if (subtitle) console.log(`Subtitle: "${subtitle}"`);
    console.log(`From file: ${filePath}`);
    console.log('');

    // Read and convert markdown
    const markdown = readFileSync(filePath, 'utf-8');
    const contentJson = markdownToSubstackJson(markdown);

    console.log(`Converted ${contentJson.content.length} content blocks`);

    // Create draft
    const draft = await createDraft(headers, config.substack_publication_url, title, subtitle, contentJson);

    console.log('\nDraft created successfully!');
    console.log(`ID: ${draft.id}`);
    console.log(`Title: ${draft.draft_title}`);
    console.log(`\nOpen in Substack:`);
    console.log(`${config.substack_publication_url}/publish/post/${draft.id}`);
    return;
  }

  console.error(`Unknown command: ${command}`);
  console.error('Run with --help for usage');
  process.exit(1);
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
