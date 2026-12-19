import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import initSqlJs, { Database } from 'sql.js';

type Source = 'Codex' | 'OpenCode' | 'Cursor';
interface Prompt { id: string; conversationId: string; conversationTitle?: string; source: Source; text: string; time: number; title: string; file?: string; }
interface Conversation { id: string; source: Source; title: string; time: number; prompts: Prompt[]; }
const MAX_TEXT = 12000;

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('AI History');
  context.subscriptions.push(output);
  const provider = new HistoryProvider(output);
  context.subscriptions.push(vscode.window.registerTreeDataProvider('folderAIHistory.history', provider));
  context.subscriptions.push(vscode.commands.registerCommand('folderAIHistory.refresh', () => provider.refresh()));
  context.subscriptions.push(vscode.commands.registerCommand('folderAIHistory.showOutput', () => output.show()));
  context.subscriptions.push(vscode.commands.registerCommand('folderAIHistory.openPrompt', (p: Prompt) => showPrompt(p)));
  context.subscriptions.push(vscode.commands.registerCommand('folderAIHistory.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', 'folderAIHistory')));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()));
  provider.refresh();
}
export function deactivate() {}

class HistoryProvider implements vscode.TreeDataProvider<HistoryItem> {
  constructor(private readonly output: vscode.OutputChannel) {}
  private emitter = new vscode.EventEmitter<HistoryItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private rows: Conversation[] = [];
  private loading = false;
  private loaded = false;
  private errors = 0;
  private refreshPending = false;
  refresh() { if (this.loading) { this.refreshPending = true; return; } void this.load(); }
  getTreeItem(item: HistoryItem) { return item; }
  async getChildren(item?: HistoryItem): Promise<HistoryItem[]> {
    if (item?.conversation) return item.conversation.prompts.map(p => new HistoryItem(p.title, vscode.TreeItemCollapsibleState.None, undefined, p));
    if (!this.loaded && !this.loading) await this.load();
    if (this.loading && !this.rows.length) return [new HistoryItem('Loading prompt history...', vscode.TreeItemCollapsibleState.None)];
    if (!this.rows.length) return [new HistoryItem(this.errors ? 'No prompts found; see AI History output for errors' : 'No prompts found for this folder', vscode.TreeItemCollapsibleState.None)];
    return this.rows.map(c => new HistoryItem(c.title, vscode.TreeItemCollapsibleState.Collapsed, c));
  }
  private async load() {
    if (this.loading) return;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder) { this.rows=[]; this.loaded=true; this.emitter.fire(undefined); return; }
    this.loading = true;
    this.errors = 0;
    const report = (message:string) => { this.errors++; this.output.appendLine(message); };
    try {
      const cfg = vscode.workspace.getConfiguration('folderAIHistory');
      const found: Prompt[] = [];
      const home = os.homedir();
      if (cfg.get<boolean>('sources.codex', true)) found.push(...await readCodex(path.join(home,'.codex','sessions'), folder, report));
      if (cfg.get<boolean>('sources.opencode', true)) found.push(...await readOpenCode(folder, report));
      if (cfg.get<boolean>('sources.cursor', true)) found.push(...await readCursor(folder, report));
      found.sort((a,b)=>a.time-b.time);
      const groups = new Map<string, Prompt[]>();
      for (const prompt of found) {
        const groupKey = `${prompt.source}:${prompt.conversationId}`;
        const group = groups.get(groupKey) || [];
        group.push(prompt);
        groups.set(groupKey, group);
      }
      this.rows = [...groups.entries()].map(([id,prompts]) => ({
        id, source:prompts[0].source, title:prompts[0].conversationTitle || prompts[0].title,
        time:Math.max(...prompts.map(p=>p.time)), prompts
      })).sort((a,b)=>b.time-a.time).slice(0,cfg.get<number>('maxItems',500));
    } catch (e) { report(`History scan failed: ${String(e)}`); }
    finally {
      this.loading = false;
      this.loaded = true;
      this.emitter.fire(undefined);
      if (this.refreshPending) { this.refreshPending = false; this.refresh(); }
    }
  }
}
class HistoryItem extends vscode.TreeItem {
  constructor(label:string, state:vscode.TreeItemCollapsibleState, readonly conversation?:Conversation, readonly prompt?:Prompt) {
    super(label,state);
    if (prompt) {
      this.description = `${prompt.source} ... ${new Date(prompt.time).toLocaleString()}`;
      this.tooltip = prompt.text.slice(0,400);
      this.command = {command:'folderAIHistory.openPrompt',title:'Open prompt',arguments:[prompt]};
      this.iconPath = new vscode.ThemeIcon('comment');
      this.contextValue = 'prompt';
    } else if (conversation) {
      this.description = `${conversation.source} | ${conversation.prompts.length} prompts | ${new Date(conversation.time).toLocaleDateString()}`;
      this.tooltip = `${conversation.source} conversation (${conversation.prompts.length} prompts)`;
      this.iconPath = new vscode.ThemeIcon(conversation.source==='Codex'?'comment-discussion':conversation.source==='Cursor'?'edit':'terminal');
      this.contextValue = 'conversation';
    }
  }
}

type Report = (message:string) => void;
async function readCodex(root:string, folder:string, report:Report):Promise<Prompt[]> {
  const files = await walk(root, f=>f.endsWith('.jsonl'));
  const out:Prompt[]=[];
  for (const file of files) {
    let cwd=''; let time=0;
    const eventPrompts:{text:string;time:number}[]=[];
    const responsePrompts:{text:string;time:number}[]=[];
    try {
      const raw=await fs.readFile(file,'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        let o:any; try{o=JSON.parse(line);}catch{continue;}
        if (o.type==='session_meta') { cwd=o.payload?.cwd||o.cwd||''; time=Date.parse(o.payload?.timestamp||o.timestamp)||time; }
        if (o.type==='response_item' && o.payload?.type==='message' && o.payload?.role==='user') {
          const text=contentText(o.payload.content);
          if (text && !text.startsWith('<environment_context>')) responsePrompts.push({text,time:Date.parse(o.timestamp)||0});
        }
        if (o.type==='event_msg' && o.payload?.type==='user_message') {
          const text=contentText(o.payload.message);
          if (text && !text.startsWith('<environment_context>')) eventPrompts.push({text,time:Date.parse(o.timestamp)||0});
        }
      }
      if (sameFolder(cwd,folder)) {
        const sessionTime = time || await mtime(file);
        const prompts = eventPrompts.length ? eventPrompts : responsePrompts;
        prompts.forEach(({text,time:promptTime},i)=>out.push({id:`${file}:${i}`,conversationId:file,conversationTitle:clip(text,90),source:'Codex',text:text.slice(0,MAX_TEXT),time:promptTime||sessionTime,title:clip(text,90),file}));
      }
    } catch (e) { report(`Codex: failed to read ${file}: ${String(e)}`); }
  }
  return out;
}

async function readOpenCode(folder:string, report:Report):Promise<Prompt[]> {
  const candidates=[path.join(os.homedir(),'.local','share','opencode','storage'),path.join(os.homedir(),'.opencode','storage'),path.join(process.env.APPDATA||'', 'opencode','storage')];
  const out:Prompt[]=[];
  for(const root of candidates) {
    const files=await walk(root,f=>f.endsWith('.json'));
    const sessions=new Map<string,any>();
    for(const file of files.filter(f=>f.toLowerCase().includes(`${path.sep}session${path.sep}`))) {
      try { const data=JSON.parse(await fs.readFile(file,'utf8')); if(data.directory && sameFolder(data.directory,folder)) sessions.set(String(data.id||path.basename(file,'.json')),data); } catch (e) { report(`OpenCode: failed to read ${file}: ${String(e)}`); }
    }
    for(const file of files.filter(f=>f.toLowerCase().includes(`${path.sep}message${path.sep}`))) {
      try {
        const data=JSON.parse(await fs.readFile(file,'utf8'));
        const info=data.info||data; const sessionId=String(info.sessionID||info.sessionId||'');
        if(!sessions.has(sessionId) || (info.role && info.role!=='user')) continue;
        let parts=data.parts||[];
        if(!parts.length) {
          const messageId=String(info.id||path.basename(file,'.json'));
          const partDir=path.join(path.dirname(path.dirname(path.dirname(file))),'part',messageId);
          parts=(await walk(partDir,f=>f.endsWith('.json'))).map(async f=>JSON.parse(await fs.readFile(f,'utf8')));
          parts=await Promise.all(parts);
        }
        const text=parts.filter((p:any)=>p.type==='text' && (p.text||'')).map((p:any)=>p.text).join('\n').trim();
        if(!text) continue;
        const created=info.time?.created||info.time?.createdAt||info.createdAt;
        out.push({id:file,conversationId:sessionId,conversationTitle:String(sessions.get(sessionId)?.title||clip(text,90)),source:'OpenCode',text:text.slice(0,MAX_TEXT),time:(typeof created==='number'?created:Date.parse(created||''))||await mtime(file),title:clip(text,90),file});
      } catch (e) { report(`OpenCode: failed to read ${file}: ${String(e)}`); }
    }
  }
  return out;
}

async function readCursor(folder:string, report:Report):Promise<Prompt[]> {
  const roots=[path.join(process.env.APPDATA||'', 'Cursor','User','workspaceStorage'),path.join(os.homedir(),'.config','Cursor','User','workspaceStorage')];
  const out:Prompt[]=[];
  let SQL: any;
  try { SQL=await initSqlJs({locateFile:(f:string)=>path.join(path.dirname(require.resolve('sql.js/dist/sql-wasm.js')),f)}); } catch (e) { report(`Cursor: SQLite reader failed: ${String(e)}`); return out; }
  for(const root of roots) for(const dir of await dirs(root)) {
    const ws=path.join(dir,'workspace.json'), dbPath=path.join(dir,'state.vscdb');
    try {
      const w=JSON.parse(await fs.readFile(ws,'utf8'));
      const wsPath=decodeWorkspace(w.folder||w.workspace||''); if(!sameFolder(wsPath,folder)) continue;
      const bytes=await fs.readFile(dbPath); const db:Database=new SQL.Database(bytes);
      const row=db.exec("SELECT value FROM ItemTable WHERE key='composer.composerData' LIMIT 1");
      if(row[0]?.values?.[0]?.[0]) {
        const val=JSON.parse(String(row[0].values[0][0]));
        const composers=Array.isArray(val)?val:(val.allComposers||val.composers||[]);
        for(const c of composers) {
          const messages=c.conversation||c.messages||c.bubbles||[];
          for(const m of messages) {
            const text=String(m.text||m.prompt||m.content||'').trim();
            if(!text || m.type==='assistant' || m.type===2 || m.speaker==='assistant') continue;
            out.push({id:`${c.composerId||c.id}:${m.bubbleId||m.id||out.length}`,conversationId:String(c.composerId||c.id),conversationTitle:String(c.name||clip(text,90)),source:'Cursor',text:text.slice(0,MAX_TEXT),time:Number(m.createdAt||m.timestamp||c.createdAt)||await mtime(dbPath),title:clip(text,90),file:dbPath});
          }
        }
      }
      db.close();
    } catch (e) { report(`Cursor: failed to read ${dbPath}: ${String(e)}`); }
  }
  return out;
}

function contentText(content:any):string { if(typeof content==='string')return content; if(!Array.isArray(content))return ''; return content.map((x:any)=>typeof x==='string'?x:x.text||'').filter(Boolean).join('\n').trim(); }
function decodeWorkspace(s:string):string { if(s.startsWith('file://')) { try{return decodeURIComponent(new URL(s).pathname.replace(/^\/(\w:)/,'$1'));}catch{} } return s; }
function sameFolder(a:string,b:string):boolean { if(!a)return false; const norm=(s:string)=>path.resolve(s).replace(/[\\/]+$/,'').toLocaleLowerCase(); const x=norm(a), y=norm(b); return x===y || x.startsWith(y+path.sep); }
function clip(s:string,n:number):string { return s.replace(/\s+/g,' ').trim().slice(0,n)+(s.trim().length>n?'...':''); }
async function mtime(file:string):Promise<number> { try{return (await fs.stat(file)).mtimeMs;}catch{return Date.now();} }
async function dirs(root:string):Promise<string[]> { try{return (await fs.readdir(root,{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>path.join(root,d.name));}catch{return [];} }
async function walk(root:string, test:(file:string)=>boolean, depth=0):Promise<string[]> { if(depth>8)return[]; let entries:any[]; try{entries=await fs.readdir(root,{withFileTypes:true});}catch{return[];} const out:string[]=[]; for(const e of entries){const p=path.join(root,e.name); if(e.isDirectory())out.push(...await walk(p,test,depth+1)); else if(test(p))out.push(p);} return out; }
async function showPrompt(p:Prompt) {
  const doc=await vscode.workspace.openTextDocument({language:'markdown',content:`# ${p.source} prompt\n\n**${new Date(p.time).toLocaleString()}**${p.file?`  \n\nSource: \`${p.file}\``:''}\n\n---\n\n${p.text}`});
  await vscode.window.showTextDocument(doc,{preview:true});
}



