// 判据管理页（I-17 新增）：按单元看当前判据版本、版本时间线、目标，保存新版本、新增目标。
const $ = (id) => document.getElementById(id);
let unit = '',lastUnit='',versionPage=1,goalPage=1,loadEpoch=0;

async function boot() {
  const shell = await hsInitShell('criteria');
  if (!shell.loggedIn) { hsRenderLogin($('gate'), boot); return; }
  $('gate').innerHTML = '';
  $('wrap').hidden = false;
  unit = new URLSearchParams(location.search).get('unit') || '';
  if (unit) { $('unitInput').value = unit; load(); }
  else $('body').innerHTML = '<div class="empty"><div class="big">先输入单元名</div>判据按单元存放，与作业的单元名一致，例如：一次函数。</div>';
}

$('loadBtn').onclick = () => {
  unit = $('unitInput').value.trim();
  if (!unit) { hsToast('请先填单元名'); return; }
  load();
};
$('unitInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loadBtn').click(); });

const scopeLabel=record=>record?.visibility==='private'?'我的私有':'公共 · 只读';
function contentHtml(content) {
  if (!content || typeof content !== 'object') return '<span class="muted">（空）</span>';
  const entries = Object.entries(content);
  if (!entries.length) return '<span class="muted">（空）</span>';
  return '<table class="tbl"><tbody>' + entries.map(([k, v]) => `<tr><td style="width:160px"><strong>${hsEsc(k)}</strong></td><td>${hsEsc(typeof v === 'string' ? v : JSON.stringify(v))}</td></tr>`).join('') + '</tbody></table>';
}

async function load() {
  if(lastUnit!==unit){lastUnit=unit;versionPage=1;goalPage=1;}
  const scope=unit,epoch=++loadEpoch,box = $('body');
  box.innerHTML = '<div class="card"><span class="muted">加载中…</span></div>';
  try {
    const data = await hsApi(`/api/teacher/criteria?unit=${encodeURIComponent(scope)}`);
    if(epoch!==loadEpoch||scope!==unit)return;
    const { current, versions, goals } = data;
    const goalRow = (g) => `<div class="row-item" style="cursor:default"><div class="avatar violet">标</div>
      <div class="grow"><div class="title">${hsEsc(g.name)} <span class="chip plain">${scopeLabel(g)}</span></div><div class="muted">创建于 ${(g.created_at || '').slice(0, 10)}</div></div>
      <span class="chip ${g.kind === 'unit_target' ? 'blue' : 'violet'}">${g.kind === 'unit_target' ? '单元目标' : '观察目标'}</span></div>`;
    const timelineRow = v => `
      <div class="tl-item"><div class="tl-dot"></div><div class="tl-body">
        <div><strong>v${v.version}</strong> <span class="chip plain">${scopeLabel(v)}</span> <span class="muted">· ${(v.created_at || '').slice(0, 19).replace('T', ' ')}</span>
        ${current && v.id === current.id ? ' <span class="chip blue">当前版本</span>' : ''}</div>
        <div style="margin-top:6px">${contentHtml(v.content)}</div>
      </div></div>`;
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px">
        <div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap">
          <h2 style="font-size:20px">${hsEsc(unit)}</h2>
          ${current ? `<span class="chip blue plain">当前 v${current.version} · ${scopeLabel(current)}</span>` : '<span class="chip amber plain">未建判据</span>'}
        </div>
        <div style="margin-top:10px">${current ? contentHtml(current.content) : '<span class="muted">还没有判据版本。</span>'}</div>
      </div>
      <div class="cols-2" style="align-items:start">
        <div class="card">
          <h3 style="font-size:16px">版本时间线（${versions.length} 版，只增不改）</h3>
          <div id="timelineRows" class="timeline" style="margin-top:12px"></div><nav id="timelinePager" class="roster-pager" aria-label="判据版本分页" hidden></nav>
        </div>
        <div class="grid">
          <div class="card">
            <h3 style="font-size:16px">目标（${goals.length}）</h3><p class="muted">公共目标只读；新增目标仅本人可用。</p>
            <div id="goalRows" class="grid" style="margin-top:10px"></div><nav id="goalPager" class="roster-pager" aria-label="目标分页" hidden></nav>
            <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
              <input id="goalName" placeholder="新目标名称" style="flex:1;min-width:140px" autocomplete="off">
              <select id="goalKind" style="width:auto">
                <option value="unit_target">单元目标</option>
                <option value="observation">观察目标</option>
              </select>
              <button id="addGoalBtn" class="secondary">新增目标</button>
            </div>
            <p class="error" id="goalErr"></p>
            
          </div>
          <div class="card">
            <h3 style="font-size:16px">保存我的私有版本</h3>
            <p class="muted" style="margin-top:0">新增版本仅本人可用，不修改公共基线或已有冻结版本。内容为 JSON 对象，例如 <code>{"达到要求": "步骤完整且结论正确", "未达到": "关键步骤缺失"}</code>。</p>
            <div class="field"><label>判据内容（JSON）<textarea id="criteriaJson" rows="6" placeholder='{"达到要求": "…", "未达到": "…"}'></textarea></label></div>
            <button id="saveBtn">保存为我的私有版本</button>
            <p class="error" id="saveErr"></p>
          </div>
        </div>
      </div>`;
    const ordered=versions.slice().reverse();
    const renderVersions=()=>{const view=hsPageSlice(ordered,versionPage);versionPage=view.page;$('timelineRows').innerHTML=view.rows.map(timelineRow).join('')||'<div class="empty"><div class="big">该单元还没有判据版本</div>在下面保存第一版。</div>';hsRenderPager($('timelinePager'),view,page=>{versionPage=page;renderVersions();});};
    const renderGoals=()=>{const view=hsPageSlice(goals,goalPage);goalPage=view.page;$('goalRows').innerHTML=view.rows.map(goalRow).join('')||'<span class="muted">该单元还没有目标。</span>';hsRenderPager($('goalPager'),view,page=>{goalPage=page;renderGoals();});};
    renderVersions();renderGoals();
    box.querySelector('#addGoalBtn').onclick = async () => {
      if(epoch!==loadEpoch||scope!==unit||box.querySelector('#addGoalBtn').disabled)return;
      const btn=box.querySelector('#addGoalBtn'),name=box.querySelector('#goalName').value.trim();
      const err = box.querySelector('#goalErr');
      if (!name) { err.textContent = '请先填目标名称'; return; }
      btn.disabled=true;try {
        await hsApi('/api/teacher/goals', {
          method: 'POST',
          body: JSON.stringify({ unit:scope, name, kind: box.querySelector('#goalKind').value }),
        });
        if(epoch===loadEpoch&&scope===unit){hsToast('我的私有目标已新增');load();}
      } catch(e){if(epoch===loadEpoch&&scope===unit)err.textContent=e.message;}
      finally{if(epoch===loadEpoch&&scope===unit)btn.disabled=false;}
    };
    box.querySelector('#saveBtn').onclick = async () => {
      if(epoch!==loadEpoch||scope!==unit||box.querySelector('#saveBtn').disabled)return;
      const btn=box.querySelector('#saveBtn'),err=box.querySelector('#saveErr');
      let content;
      try { content = JSON.parse(box.querySelector('#criteriaJson').value || '{}'); }
      catch { err.textContent = 'JSON 写错了，请检查括号与引号'; return; }
      if (!content || typeof content !== 'object' || Array.isArray(content)) { err.textContent = '内容须为 JSON 对象'; return; }
      btn.disabled=true;try {
        const { criteria } = await hsApi('/api/teacher/criteria', {
          method: 'POST', body: JSON.stringify({ unit:scope, content }),
        });
        if(epoch===loadEpoch&&scope===unit){hsToast(`已保存我的私有 v${criteria.version}`);load();}
      }catch(e){if(epoch===loadEpoch&&scope===unit)err.textContent=e.message;}
      finally{if(epoch===loadEpoch&&scope===unit)btn.disabled=false;}
    };
  } catch (e) {
    if(epoch!==loadEpoch||scope!==unit)return;
    box.innerHTML = `<div class="card"><span class="error">${hsEsc(e.message)}</span></div>`;
  }
}

boot();
