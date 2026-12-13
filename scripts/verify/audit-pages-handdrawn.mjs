/** Read-only visual audit: actual pages, isolated HTTP responses, no workspace DB. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { servePublicArt } from './public-art.mjs'

const WEB=resolve(import.meta.dirname,'../../apps/web')
const OUT=resolve(import.meta.dirname,'../../docs/design/handdrawn-v1/audit-v13')
const {build}=createRequire(join(WEB,'package.json'))('esbuild')
const work=await mkdtemp(join(tmpdir(),'mdocs-pages-audit-'))
const sleep=ms=>new Promise(done=>setTimeout(done,ms))
const report={fixture:'Actual page components and ErrorBoundary; isolated HTTP shared-document/shared-AI fixtures; AI writing, CSV preview, image viewer and assistant dialog use their real components, the gallery uses exact class markup. Toast/PDF are exact App.tsx markup with fixed data, not an export or notification operation.',states:[],requests:[]}
let chrome,socket,server
try {
  await mkdir(OUT,{recursive:true})
  await build({stdin:{resolveDir:WEB,loader:'tsx',contents:`
    import {useEffect,useRef,useState} from 'react'
    import {createRoot} from 'react-dom/client'
    import {Clock,GitBranch,Image as ImageIcon,Lightbulb,MessageSquare,Plus,Search,Share2,SlidersHorizontal,Send,Sparkles,X} from 'lucide-react'
    import AdminWorkspace from './src/pages/AdminPage'
    import LoginPage from './src/pages/LoginPage'
    import SearchPage from './src/pages/SearchPage'
    import SharedDocumentPage from './src/pages/SharedDocumentPage'
    import SharedAiChatPage from './src/pages/SharedAiChatPage'
    import AiWritingDialog from './src/components/ai/AiWritingDialog'
    import AiCsvPreviewDialog from './src/components/ai/AiCsvPreviewDialog'
    import ImageViewer from './src/components/ui/ImageViewer'
    import MobileTabBar from './src/components/layout/MobileTabBar'
    import CommandPalette from './src/pages/CommandPalette'
    import BootScreen from './src/pages/BootScreen'
    import HomeDashboard,{FolderOverview} from './src/pages/HomePage'
    import DocumentListPage from './src/pages/DocumentListPage'
    import ErrorBoundary from './src/components/ui/ErrorBoundary'
    import ArtIcon from './src/components/ui/ArtIcon'
    import './src/styles/ai-image-gallery.css'
    import './src/styles/index.css'
    const noop=()=>{}, user={id:'audit-admin',name:'审计管理员',email:'admin@example.test',role:'admin'}
    const docs=[{id:'audit-doc',kind:'document',title:'设计协作计划',version:3,updatedAt:'2026-11-17T03:00:00Z'}, {id:'audit-folder',kind:'folder',title:'团队资料',version:1,updatedAt:'2026-11-16T04:00:00Z'}]
    const results=[{...docs[0],snippet:'在这里整理设计、讨论与行动，继续完善协作计划。'}, {...docs[1],snippet:'团队公共参考资料。'}]
    const inviteProps={email:'',setEmail:noop,role:'member',setRole:noop,link:'',error:'',busy:false,copied:false,onSubmit:e=>e.preventDefault(),onCopy:noop}
    function ThrowingChild(){throw new Error('审计 fixture：页面组件渲染失败示例')}
    const chatRows=[['首页改版讨论','2 分钟前'],['周报提纲','昨天'],['插图提示词','11 月 20 日']]
    function AiChatDialog({conversation}){
      const ref=useRef(null)
      useEffect(()=>{const node=ref.current;if(node&&!node.open)node.showModal();return()=>{if(node&&node.open)node.close()}},[])
      return <dialog ref={ref} className="ai-dialog" aria-label="AI 助手">
        <div className="ai-dialog-frame">
          <aside className="ai-rail" aria-label="AI 助手信息与对话记录">
            <div className="ai-rail-top">
              <div className="ai-rail-brand">
                <span className="ai-mark"><ArtIcon name="brand-spark" fallback={<Sparkles size={18}/>}/></span>
                <div><b>AI 助手</b><small>Marvelous Docs</small></div>
              </div>
            </div>
            <div className="ai-service-state" role="status"><i aria-hidden="true"/><span>AI 服务已配置</span></div>
            <div className="ai-rail-history" role="region" aria-label="对话记录">
              <div className="ai-history-head"><div><Search size={13} aria-hidden="true"/><b>对话记录</b></div></div>
              <label className="ai-history-search"><Search size={13} aria-hidden="true"/><input placeholder="搜索对话" aria-label="搜索对话" readOnly/></label>
              <div className="ai-history-tabs" role="group" aria-label="对话分类">
                <button type="button" aria-pressed="true">进行中</button>
                <button type="button" aria-pressed="false">已归档</button>
              </div>
              <div className="ai-history-list" role="list">
                {chatRows.map((row,index)=><div key={row[0]} role="listitem" className={'ai-chat-row'+(index===0?' is-active':'')}>
                  <div className="ai-chat-main"><button type="button" className="ai-chat-select" aria-current={index===0?'true':undefined}>
                    <span className="ai-chat-title-line"><span className="ai-chat-title">{row[0]}</span></span>
                    <span className="ai-chat-time">{row[1]}</span>
                  </button></div>
                </div>)}
              </div>
            </div>
            <dl className="ai-rail-facts">
              <div><dt>当前对话</dt><dd>{conversation?'4 条消息':'尚未开始'}</dd></div>
              <div><dt>图片</dt><dd>test-image</dd></div>
              <div><dt>工具</dt><dd>搜索与文件</dd></div>
            </dl>
            <p className="ai-rail-privacy">对话会保存到历史记录；关闭后再次打开会保留当前对话。</p>
          </aside>
          <section className="ai-main">
            <header className="ai-header">
              <div className="ai-header-copy">
                <h2>{conversation?'首页改版讨论':'新对话'}</h2>
                <p>{conversation?'这段对话共 4 条消息。':'问问题、整理内容，或生成一张插图。'}</p>
              </div>
              <div className="ai-header-actions">
                <label className="ai-model-picker"><span className="ai-model-picker-label">模型</span><select defaultValue="test-chat"><option value="test-chat">test-chat</option></select></label>
                <button type="button" className="ai-new-btn"><ImageIcon size={15}/><span>我的图片</span></button>
                <button type="button" className="ai-new-btn"><Plus size={15}/><span>新对话</span></button>
                <button type="button" className="ai-new-btn"><Clock size={15}/><span>临时对话</span></button>
                <button type="button" className="icon-btn" aria-label="分享对话"><Share2 size={16}/></button>
                <button type="button" className="icon-btn" aria-label="个性化设置"><SlidersHorizontal size={16}/></button>
                <button type="button" className="icon-btn" aria-label="关闭 AI 助手"><X size={18}/></button>
              </div>
            </header>
            <div className="ai-scroll"><div className="ai-reading-column">
              {conversation?<div className="ai-message-list">
                <article className="ai-message ai-message-user">
                  <div className="ai-message-meta"><span>你</span></div>
                  <div className="ai-message-surface is-user"><div className="ai-message-text">帮我把本周的设计评审整理成三条结论，语气简洁一点。</div></div>
                </article>
                <article className="ai-message ai-message-assistant">
                  <div className="ai-message-meta"><span>AI 助手</span><small>对话</small></div>
                  <div className="ai-message-surface">
                    <div className="ai-message-text"><div className="ai-markdown">
                      <p>本周设计评审可以收敛成三点：</p>
                      <ul>
                        <li><strong>信息层级</strong>：首页先给最近更新，再放统计。</li>
                        <li><strong>操作入口</strong>：新建与多选保持同一行、同一高度。</li>
                        <li><strong>视觉语气</strong>：纸张、铅笔与手写标题贯穿全部页面。</li>
                      </ul>
                      <blockquote><p>结论不是更多组件，而是更少、更一致的组件。</p></blockquote>
                      <table><thead><tr><th>事项</th><th>负责人</th></tr></thead><tbody><tr><td>导航收敛</td><td>林一</td></tr><tr><td>主题校对</td><td>周明</td></tr></tbody></table>
                    </div></div>
                    <details className="ai-citations"><summary className="ai-citations-summary">参考来源 <span className="ai-citations-count">1</span></summary>
                      <ol className="ai-citation-list"><li className="ai-citation-item"><span className="ai-citation-index">1</span><span className="ai-citation-link"><span className="ai-citation-title">设计评审记录</span><span className="ai-citation-host">docs.example.test</span></span></li></ol>
                    </details>
                    <span className="ai-thinking" role="status"><i className="motion-breathe" aria-hidden="true"/><span>正在思考…</span></span>
                  </div>
                </article>
              </div>:<div className="ai-empty">
                <span className="ai-empty-eyebrow">手边助手</span>
                <h3>从一句话开始，把想法写下来。</h3>
                <p>可以问问题、梳理资料，也可以让助手画一张手绘插图。对话会保存在左侧历史里，随时继续。</p>
                <div className="ai-starters" aria-label="试试这些开场">
                  <button type="button" className="ai-starter"><span className="ai-starter-icon"><Lightbulb size={18}/></span><span><b>解释一个概念</b><small>先给结论，再用例子讲明白</small></span><span className="ai-starter-arrow" aria-hidden="true">→</span></button>
                  <button type="button" className="ai-starter"><span className="ai-starter-icon"><GitBranch size={18}/></span><span><b>把流程画成示意图</b><small>文字说明 + 可读的流程</small></span><span className="ai-starter-arrow" aria-hidden="true">→</span></button>
                  <button type="button" className="ai-starter"><span className="ai-starter-icon"><ImageIcon size={18}/></span><span><b>生成一张插图</b><small>描述画面、气质和构图</small></span><span className="ai-starter-arrow" aria-hidden="true">→</span></button>
                  <button type="button" className="ai-starter"><span className="ai-starter-icon"><Sparkles size={18}/></span><span><b>润色一段文字</b><small>保留原意，写得更利落</small></span><span className="ai-starter-arrow" aria-hidden="true">→</span></button>
                </div>
              </div>}
            </div></div>
            <div className="ai-composer">
              <div className="ai-composer-head">
                <div className="ai-mode-picker" role="group" aria-label="回答方式">
                  <button type="button" aria-pressed="true"><Sparkles size={13}/>自动</button>
                  <button type="button" aria-pressed="false"><MessageSquare size={13}/>对话</button>
                  <button type="button" aria-pressed="false"><ImageIcon size={13}/>插图</button>
                </div>
                <span className="ai-context-note">对话会保存到历史记录</span>
              </div>
              <div className="ai-input-shell">
                <textarea placeholder="问点什么，或描述你想画的插图…" aria-label="输入消息" defaultValue=""/>
                <button type="button" className="ai-send"><Send size={14}/>发送</button>
              </div>
              <div className="ai-composer-foot"><span>Enter 发送 · Shift+Enter 换行</span><span>AI 也可能出错，请核对重要信息。</span></div>
            </div>
          </section>
        </div>
      </dialog>
    }
    function AiGalleryDialog(){
      const ref=useRef(null)
      useEffect(()=>{const node=ref.current;if(node&&!node.open)node.showModal();return()=>{if(node&&node.open)node.close()}},[])
      const captions=['深夜书桌上的写作时光','团队评审的流程示意图','春天散步的手绘小景']
      return <dialog ref={ref} className="ai-image-gallery" aria-label="我的图片">
        <header className="ai-gallery-header">
          <h2>我的图片</h2>
          <div className="ai-gallery-actions" role="group" aria-label="图片库">
            <button type="button" aria-pressed="true">图库</button>
            <button type="button" aria-pressed="false">已移除</button>
            <button type="button">新建插图</button>
          </div>
          <button type="button" className="ai-gallery-close" aria-label="关闭">×</button>
        </header>
        <main className="ai-gallery-body"><div className="ai-gallery-list">
          <ul className="ai-gallery-grid">
            {captions.map((caption)=><li key={caption}><button type="button" className="ai-gallery-tile">
              <span className="ai-gallery-thumb"><img src="/art/handdrawn-v1/icons/notebook.webp" alt=""/></span>
              <span className="ai-gallery-caption">{caption}</span>
            </button></li>)}
          </ul>
        </div></main>
      </dialog>
    }
    function Home(){return <div className="app-shell" style={{height:'100dvh'}}><main className="main-area"><HomeDashboard documents={docs} favorites={new Set(['audit-doc'])} query="" trash={false} favoritesView={false} recentView={false} stats={{documents:1,folders:1,members:2,openComments:1,trashed:0}} onOpen={noop} onCreate={noop} onImport={noop} onCreateFolder={noop} onRestore={async()=>{}} onPermanentDelete={async()=>{}} onEmptyTrash={noop}/></main><MobileTabBar active="home" onHome={noop} onAll={noop} onCreate={noop} onAssistant={noop} onMore={noop}/></div>}
    function Harness(){
      const scene=new URLSearchParams(location.search).get('scene')||'admin-failed'
      const [scope,setScope]=useState('all'),[index,setIndex]=useState(2)
      useEffect(()=>{window.__auditScene=scene},[scene])
      if(scene.startsWith('admin-'))return <AdminWorkspace user={user} members={[user,{id:'member',name:'林一',email:'lin@example.test',role:'member'}]} membersBusy={scene==='admin-loading'} updateInfo={{version:'0.1.79',url:'https://example.test/release',status:scene==='admin-failed'?'failed':scene==='admin-running'?'running':'available'}} notice={scene==='admin-failed'?'数据库备份失败，服务仍保持原版本。':''} showInvite={false} onBack={noop} onOpenInvite={noop} onStartUpdate={noop} onLogout={noop} onCloseInvite={noop} inviteProps={inviteProps}/>
      if(scene.startsWith('login-'))return <LoginPage onLogin={noop} onAccepted={noop} error={scene==='login-error'?'邮箱或密码不正确，请重新输入。':''} busy={scene==='login-busy'}/>
      if(scene==='boot')return <BootScreen/>
      if(scene==='ai-writing')return <AiWritingDialog token="" markdown="# 首页改版讨论" initial={{title:'首页改版讨论',content:{schemaVersion:1,doc:{type:'doc',content:[
        {type:'heading',attrs:{level:2},content:[{type:'text',text:'首页改版讨论'}]},
        {type:'paragraph',content:[{type:'text',text:'把最近更新放在最前面，统计退成一行，收藏与全部文档放到侧边。'}]},
        {type:'blockquote',content:[{type:'paragraph',content:[{type:'text',text:'结论不是更多组件，而是更少、更一致的组件。'}]}]},
        {type:'bulletList',content:[
          {type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'信息层级：先最近更新，再统计。'}]}]},
          {type:'listItem',content:[{type:'paragraph',content:[{type:'text',text:'操作入口：新建与多选保持同一行、同一高度。'}]}]}
        ]}
      ]}}} as never} onDismiss={noop} onSaveToLibrary={async()=>{}} onDraftChange={()=>true} chatSaveState="saved" temporary onRetryChatSave={noop}/>
      if(scene==='ai-csv')return <AiCsvPreviewDialog name="团队统计.csv" loadFile={async()=>new Blob([['姓名,城市,数量','林一,杭州,12','周明,上海,8','许知,成都,5'].join('\\n')],{type:'text/csv'})} onClose={noop}/>
      if(scene==='ai-viewer')return <ImageViewer src="/art/handdrawn-v1/icons/notebook.webp" alt="手绘笔记本" caption="手绘风格的笔记本与铅笔" onClose={noop}/>
      if(scene==='ai-gallery')return <AiGalleryDialog/>
      if(scene==='ai-chat-empty')return <AiChatDialog conversation={false}/>
      if(scene==='ai-chat')return <AiChatDialog conversation/>
      if(scene==='shared-ai')return <SharedAiChatPage token="audit-ai"/>
      if(scene.startsWith('shared-'))return <SharedDocumentPage token={scene}/>
      if(scene.startsWith('search-'))return <div className="app-shell" style={{height:'100dvh'}}><main className="main-area"><SearchPage query="协作计划" scope={scope} onScope={setScope} results={scene==='search-results'?results:[]} loading={scene==='search-loading'} onOpen={noop}/></main></div>
      if(scene==='palette')return <><Home/><CommandPalette query="协作" onQuery={noop} scope={scope} onScope={setScope} index={index} onIndex={setIndex} results={results} loading={false} onClose={noop} onOpen={noop} onCreate={noop} onHome={noop}/></>
      if(scene==='folder-empty')return <div className="app-shell"><main className="main-area"><FolderOverview folder={docs[1]} items={[]} onCreate={noop} onImport={noop} onCreateFolder={noop} onOpen={noop}/></main></div>
      if(scene==='trash')return <div className="app-shell" style={{height:'100dvh'}}><main className="main-area"><HomeDashboard documents={docs} favorites={new Set()} query="" trash favoritesView={false} recentView={false} stats={{documents:1,folders:1,members:2,openComments:1,trashed:2}} trashRetentionDays={30} onOpen={noop} onCreate={noop} onImport={noop} onCreateFolder={noop} onRestore={async()=>{}} onPermanentDelete={async()=>{}} onEmptyTrash={noop}/></main></div>
      if(scene==='document-list')return <div className="app-shell"><main className="main-area"><DocumentListPage documents={docs} favorites={new Set(['audit-doc'])} query="" onOpen={noop} onCreate={noop}/></main></div>
      if(scene==='folder')return <div className="app-shell"><main className="main-area"><FolderOverview folder={docs[1]} items={docs} onCreate={noop} onImport={noop} onCreateFolder={noop} onOpen={noop}/></main></div>
      if(scene==='document-list-empty')return <div className="app-shell"><main className="main-area"><DocumentListPage documents={[]} favorites={new Set()} query="" onOpen={noop} onCreate={noop}/></main></div>
      if(scene==='error-boundary')return <ErrorBoundary><ThrowingChild/></ErrorBoundary>
      if(scene==='toast')return <><Home/><div className="notice-toast">分享链接已复制<button aria-label="关闭提示" title="关闭提示" onClick={noop}><X size={13}/></button></div></>
      if(scene==='pdf')return <><Home/><div className="pdf-progress motion-fade" role="dialog" aria-modal="true" aria-label="正在生成 PDF"><div className="pdf-progress-card motion-sheet"><span className="pdf-progress-title">正在生成 PDF…</span><span className="pdf-progress-track" aria-hidden="true"><i style={{'--progress':.66}}/></span><span className="pdf-progress-hint">文档较长时需要几秒钟，请保持页面打开。</span></div></div></>
      return <Home/>
    }
    createRoot(document.getElementById('root')).render(<Harness/>);
  `},bundle:true,format:'iife',platform:'browser',target:'chrome110',jsx:'automatic',outfile:join(work,'app.js'),external:['/art/*'],loader:{'.woff2':'empty','.woff':'empty','.ttf':'empty','.eot':'empty'},logLevel:'warning',define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'}})
  const js=await readFile(join(work,'app.js')), css=(await readFile(join(work,'app.css'),'utf8')).replace(/^@import[^\n]*\n/gm,'')
  const p=text=>({type:'paragraph',content:[{type:'text',text}]})
  const shared={id:'read-only-fixture',title:'设计协作手册 · 只读分享',permission:'viewer',updatedAt:'2026-11-17T03:00:00Z',content:{schemaVersion:1,doc:{type:'doc',content:[
    {type:'blockquote',content:[p('每一个好想法，都值得认真记录。')]},
    {type:'heading',attrs:{level:2},content:[{type:'text',text:'本周待办'}]},
    {type:'taskList',content:[{type:'taskItem',attrs:{checked:true},content:[p('确认需求：已经完成')]},{type:'taskItem',attrs:{checked:false},content:[p('交互方案：等待补充')]}]},
    {type:'table',content:[{type:'tableRow',content:[{type:'tableHeader',content:[p('事项')]},{type:'tableHeader',content:[p('负责人')]}]},{type:'tableRow',content:[{type:'tableCell',content:[p('界面与交互')]},{type:'tableCell',content:[p('林一')]}]}]},
    {type:'codeBlock',attrs:{language:'javascript'},content:[{type:'text',text:'const status = "已完成";\nconsole.log(status);'}]}
  ]}}}
  const sharedChat={title:'首页改版讨论',createdAt:'2026-11-17T03:00:00Z',messages:[
    {role:'user',content:'首页现在信息太散，怎么收敛？'},
    {role:'assistant',content:'可以按三个层次收：\n\n1. **最近更新**成为主角。\n2. **统计**退成一行。\n3. **收藏与全部文档**放到侧边。',sources:[{url:'https://docs.example.test/review',title:'设计评审记录',startIndex:3,endIndex:9}]}
  ]}
  server=createServer((req,res)=>{
    if(servePublicArt(req,res))return
    if(req.url==='/app.js'){res.setHeader('Content-Type','text/javascript');res.end(js);return}
    if(req.url==='/app.css'){res.setHeader('Content-Type','text/css');res.end(css);return}
    if(req.url?.startsWith('/api/')){
      report.requests.push({method:req.method,path:req.url})
      res.setHeader('Content-Type','application/json')
      if(req.url.includes('shared-loading'))return
      if(req.url.includes('shared-error')){res.statusCode=404;res.end(JSON.stringify({error:{message:'expired'}}));return}
      if(req.url.startsWith('/api/v1/shared/ai/')){res.end(JSON.stringify({chat:sharedChat}));return}
      if(req.url.startsWith('/api/v1/shared/')){res.end(JSON.stringify({document:shared}));return}
      res.statusCode=404;res.end('{}');return
    }
    res.setHeader('Content-Type','text/html;charset=utf-8');res.end('<!doctype html><html lang="zh-CN" data-theme="handdrawn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
  })
  await new Promise(done=>server.listen(0,'127.0.0.1',done))
  const origin='http://127.0.0.1:'+server.address().port
  chrome=spawn(process.env.CHROME_PATH||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+join(work,'profile'),'--window-size=1280,900','about:blank'],{stdio:'ignore'})
  let port
  for(let i=0;i<70;i++){try{port=(await readFile(join(work,'profile/DevToolsActivePort'),'utf8')).split('\n')[0];break}catch{await sleep(150)}}
  assert.ok(port)
  const version=await(await fetch('http://127.0.0.1:'+port+'/json/version')).json()
  socket=new WebSocket(version.webSocketDebuggerUrl);await new Promise((done,reject)=>{socket.onopen=done;socket.onerror=reject})
  let id=0;const pending=new Map()
  socket.onmessage=event=>{const m=JSON.parse(event.data),p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);if(m.error)p.reject(new Error(JSON.stringify(m.error)));else p.done(m.result)}
  const send=(method,params={},sessionId)=>new Promise((done,reject)=>{const seq=++id,timer=setTimeout(()=>{pending.delete(seq);reject(new Error(method+' timed out'))},10000);pending.set(seq,{done,reject,timer});socket.send(JSON.stringify({id:seq,method,params,sessionId}))})
  const {targetId}=await send('Target.createTarget',{url:origin}),{sessionId}=await send('Target.attachToTarget',{targetId,flatten:true})
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||'browser exception');return r.result.value}
  const until=async expression=>{for(let i=0;i<80;i++){if(await evaluate(expression))return;await sleep(70)}throw new Error('condition not reached: '+expression)}
  const cases=[
    ['home','.home-hero',['.home-hero','.home-hero h1','.eyebrow','.stats-grid','.stat-card','.home-columns','.home-row','.home-row-icon','.home-section-side','.hero-actions .primary-btn']],
    ['document-list','.document-list-main',['.document-list-head h1','.document-list-main','.document-list-time']],
    ['folder','.folder-item',['.folder-overview-head h1','.folder-item']],
    ['trash','.home-row-actions',['.home-hero','.home-row','.home-row-actions button','.home-empty']],
    ['admin-failed','.admin-update-card',['.admin-section','.admin-update-card','.admin-update-icon','.admin-update-copy b','.role-badge','.admin-status','.notice-toast']],
    ['admin-running','.admin-update-card',['.admin-update-icon img','.admin-update-icon svg','.admin-update-copy b']],
    ['login-error','.login-error',['.login-card','.login-card input','.login-error','.login-card::before']],
    ['login-busy','.login-spinner',['.login-spinner','.login-submit']],
    ['search-results','.search-hit',['.search-page','.search-scope button.active','.search-hit','.search-hit .art-icon']],
    ['search-empty','.home-empty',['.home-empty','.search-hero h1']],
    ['shared-readonly','.shared-document-title',['.shared-logo','.shared-content','.shared-document-title','.shared-content blockquote','.shared-content pre','.shared-content table','.shared-content ul.task-list','.shared-badge']],
    ['shared-error','[role=alert]',['.shared-content','.shared-state','.secondary-btn']],
    ['shared-loading','[role=status]',['.shared-state','.login-spinner']],
    ['ai-chat-empty','.ai-dialog[open]',['.ai-dialog-frame','.ai-rail','.ai-header h2','.ai-header h2::after','.ai-empty','.ai-starters','.ai-starter','.ai-composer','.ai-input-shell','.ai-send']],
    ['ai-chat','.ai-message-list',['.ai-rail','.ai-chat-row.is-active','.ai-message-surface.is-user','.ai-message-assistant .ai-message-surface','.ai-markdown blockquote','.ai-markdown table','.ai-citation-item','.ai-composer']],
    ['ai-writing','.ai-writing-paper',['.ai-writing-dialog','.ai-writing-header h2','.ai-writing-paper','.ai-writing-title','.ai-writing-body','.ai-writing-body blockquote','.ai-writing-actions button']],
    ['ai-csv','.ai-csv-preview__header',['.ai-csv-preview-dialog','.ai-csv-preview__header','.ai-csv-preview__body table','.ai-csv-preview-dialog th','.ai-csv-preview__toggle']],
    ['ai-viewer','.ai-image-viewer-stage',['.ai-image-viewer','.ai-image-viewer-header h2','.ai-image-viewer-stage','.ai-image-viewer-actions button']],
    ['ai-gallery','.ai-gallery-grid',['.ai-image-gallery','.ai-gallery-header h2','.ai-gallery-tile','.ai-gallery-thumb','.ai-gallery-caption']],
    ['shared-ai','.shared-ai-content .ai-message-list',['.shared-ai-content','.shared-document-title','.ai-message-surface.is-user','.ai-markdown blockquote','.ai-citation-item','.shared-badge']],
    ['palette','.command-palette',['.command-palette','.command-backdrop','.command-list button.active']],
    ['error-boundary','.error-card',['.error-card','.error-icon','.error-card pre']],
    ['toast','.notice-toast',['.notice-toast','.notice-toast button']],
    ['pdf','.pdf-progress-card',['.pdf-progress-card','.pdf-progress-track','.pdf-progress']],
  ]
  for(const width of [1280,390]){
    await send('Emulation.setDeviceMetricsOverride',{width,height:width===390?844:900,deviceScaleFactor:1,mobile:false},sessionId)
    for(const [scene,ready,selectors] of cases){
      if(width===390&&!['home','trash','document-list','folder','admin-failed','login-error','search-results','shared-readonly','error-boundary','toast','ai-chat-empty','ai-chat','shared-ai','ai-writing','ai-csv','ai-viewer','ai-gallery'].includes(scene))continue
      await send('Page.navigate',{url:origin+'/?scene='+scene},sessionId)
      await until('window.__auditScene==='+JSON.stringify(scene)+'&&Boolean(document.querySelector('+JSON.stringify(ready)+'))')
      await evaluate('document.fonts.ready');await sleep(700)
      const state=await evaluate(`(()=>{
        const result={};for(const selector of ${JSON.stringify(selectors)}){
          const pseudo=selector.endsWith('::before')?'::before':null,n=document.querySelector(pseudo?selector.slice(0,-8):selector);if(!n){result[selector]=null;continue}
          const s=getComputedStyle(n,pseudo),r=n.getBoundingClientRect();result[selector]={tag:n.tagName,box:[r.x,r.y,r.width,r.height],background:s.backgroundImage,backgroundColor:s.backgroundColor,border:s.border,borderImage:s.borderImageSource,borderRadius:s.borderRadius,shadow:s.boxShadow,backdrop:s.backdropFilter,color:s.color,fontFamily:s.fontFamily,animation:s.animationName,display:s.display,overflowX:n.scrollWidth>n.clientWidth}
        }
        return {styles:result,taskMarkup:document.querySelector('.task-list')?.outerHTML,documentOverflowX:document.documentElement.scrollWidth>innerWidth}
      })()`)
      const file='pages-'+scene+'-'+(width===390?'phone':'desktop')+'.png'
      const metrics=await send('Page.getLayoutMetrics',{},sessionId),size=metrics.cssContentSize
      const shot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width:Math.ceil(size.width),height:Math.min(1800,Math.ceil(size.height)),scale:1}},sessionId)
      await writeFile(join(OUT,file),Buffer.from(shot.data,'base64'))
      report.states.push({scene,width,file,evidence:scene==='toast'||scene==='pdf'?'exact App markup; copied DOM only':'actual page/component',...state})
      console.log('audited '+scene+' '+width)
    }
  }
  await writeFile(join(OUT,'pages-visual-evidence.json'),JSON.stringify(report,null,2)+'\n')
  console.log('Read-only pages audit captured '+report.states.length+' states in '+OUT)
} finally {
  socket?.close();if(chrome){const stopped=new Promise(done=>chrome.once('exit',done));chrome.kill();await Promise.race([stopped,sleep(2500)])}
  server?.closeAllConnections();if(server)await new Promise(done=>server.close(done))
  assert.equal(dirname(resolve(work)),resolve(tmpdir()));assert.ok(basename(work).startsWith('mdocs-pages-audit-'))
  await rm(work,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
