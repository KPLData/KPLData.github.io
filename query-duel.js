/* Two enabled parties mean actual opponents in the same recorded game. */
const dqBlankSide = enabled => ({enabled,team:[],player:[],hero:[],camp:"",bp:"pick",exclude:{camp:false,bp:false},excludeIds:{team:[],player:[],hero:[]}});
const DQ_PLAYER_SORT_KEYS=["kills","deaths","assists","kda"];
const DQ_SMALL_SORT_KEYS=["date","duration","winner_kills","loser_kills","total_kills","kill_diff",...DQ_PLAYER_SORT_KEYS];
const DQ={view:"game",matchSort:"date",matchOrder:"desc",smallSort:"date",smallOrder:"desc",shared:{bo:[],league:[],year_from:"",year_to:"",duration_min:"",duration_max:""},sides:[dqBlankSide(true),dqBlankSide(false)],selectionModes:{},page:1,size:50,request:0};
function dqParse(query){
  if(!query)return;
  const p=new URLSearchParams(query);
  DQ.view=["game","player","hero"].includes(p.get("view"))?p.get("view"):p.get("player")?"player":p.get("hero")?"hero":"game";
  DQ.matchSort=["date","duration"].includes(p.get("match_sort"))?p.get("match_sort"):"date";
  DQ.matchOrder=["asc","desc"].includes(p.get("match_order"))?p.get("match_order"):"desc";
  DQ.smallSort=DQ_SMALL_SORT_KEYS.includes(p.get("small_sort"))?p.get("small_sort"):"date";
  DQ.smallOrder=["asc","desc"].includes(p.get("small_order"))?p.get("small_order"):"desc";
  DQ.shared={bo:(p.get("bo")||"").split(",").filter(x=>["1","3","5","7","9"].includes(x)),league:(p.get("league")||"").split(",").filter(Boolean),year_from:p.get("year_from")||"",year_to:p.get("year_to")||"",duration_min:p.get("duration_min")||"",duration_max:p.get("duration_max")||""};
  DQ.sides=[dqBlankSide(true),dqBlankSide(false)];
  if(p.has("left")||p.has("right")){
    ["left","right"].forEach((key,i)=>{
      let raw={};try{raw=JSON.parse(p.get(key)||"{}");}catch(_){}
      if(!raw||typeof raw!=="object")raw={};
      for(const k of ["team","player","hero"])DQ.sides[i][k]=Array.isArray(raw[k])?[...new Set(raw[k].map(String))]:[];
      DQ.sides[i].enabled=raw.enabled===undefined?i===0:raw.enabled===true;
      DQ.sides[i].camp=["1","2"].includes(String(raw.camp))?String(raw.camp):"";
      DQ.sides[i].bp=["pick","ban","any"].includes(raw.bp)?raw.bp:"pick";
      for(const k of ["team","player","hero"]){
        const excluded=raw.exclude?.[k];
        DQ.sides[i].excludeIds[k]=Array.isArray(raw.excludeIds?.[k])?[...new Set(raw.excludeIds[k].map(String))]:Array.isArray(excluded)?[...new Set(excluded.map(String))]:excluded===true?[...DQ.sides[i][k]]:[];
        if(excluded===true)DQ.sides[i][k]=[];
      }
      DQ.sides[i].exclude.camp=false;
      DQ.sides[i].exclude.bp=raw.exclude?.bp===true;
    });
  }else{
    for(const k of ["team","player","hero"])DQ.sides[0][k]=(p.get(k)||"").split(",").filter(Boolean);
    DQ.sides[0].bp=p.get("bp")||"pick";
    let rel=[];try{rel=JSON.parse(p.get("relations")||"[]");}catch(_){}
    if(Array.isArray(rel))for(const r of rel){
      if(r?.rel?.startsWith("opponent_")){
        const kind=r.rel==="opponent_team"?"team":"player";
        DQ.sides[0][kind]=DQ.sides[0][kind].filter(x=>x!==r.target);
        DQ.sides[1][kind].push(r.target);DQ.sides[1].enabled=true;
        if(r.kind==="hero"){
          DQ.sides[0].hero=DQ.sides[0].hero.filter(x=>x!==r.id);
          DQ.sides[1].hero.push(r.id);
        }
      }
    }
  }
  DQ.page=Math.max(1,parseInt(p.get("page"),10)||1);
  DQ.size=[25,50,100,200].includes(+p.get("size"))?+p.get("size"):50;
}
function dqParams(forApi=false){
  const sides=forApi?dqQuerySides():DQ.sides;
  const p={view:DQ.view,left:JSON.stringify(sides[0]),right:JSON.stringify(sides[1]),page:DQ.page,size:DQ.size};
  if(DQ.shared.league.length)p.league=DQ.shared.league.join(",");
  for(const k of ["year_from","year_to","duration_min","duration_max"])if(DQ.shared[k]&&(!k.startsWith("duration_")||DQ.view!=="game"))p[k]=DQ.shared[k];
  if(DQ.view==="game"&&DQ.shared.bo.length)p.bo=DQ.shared.bo.join(",");
  if(DQ.view==="game"&&DQ.matchSort!=="date")p.match_sort=DQ.matchSort;
  if(DQ.view==="game"&&DQ.matchOrder!=="desc")p.match_order=DQ.matchOrder;
  if(DQ.view!=="game"&&DQ.smallSort!=="date")p.small_sort=DQ.smallSort;
  if(DQ.view!=="game"&&DQ.smallOrder!=="desc")p.small_order=DQ.smallOrder;
  return p;
}
function dqQuerySides(){
  return DQ.sides.map(side=>{
    const copy={...side,team:[...side.team],player:[...side.player],hero:[...side.hero],exclude:{...side.exclude},excludeIds:Object.fromEntries(Object.entries(side.excludeIds).map(([k,v])=>[k,[...v]]))};
    if(DQ.view==="game"){
      copy.player=[];copy.hero=[];copy.excludeIds.player=[];copy.excludeIds.hero=[];copy.camp="";copy.exclude.camp=false;copy.bp="pick";copy.exclude.bp=false;
    }
    return copy;
  });
}
function dqSync(){const p=new URLSearchParams(dqParams());if(DQ.page===1)p.delete("page");if(DQ.size===50)p.delete("size");history.replaceState(null,"",`#/data?${p}`);}
function dqItems(kind){
  if(kind==="league")return [{id:"__kpl__",name:"KPL 联赛",detail:"春 / 夏 / 秋季赛及年度总决赛"},...S.meta.leagues.map(x=>({id:x.league_id,name:x.league_name,icon:x.icon,detail:`${x.n} 局`}))];
  if(kind==="team")return S.teams.filter(x=>x.games>0).map(x=>({id:x.team_id,name:x.team_name,icon:x.icon,detail:`${x.games} 局`}));
  if(kind==="player")return S.players.filter(x=>x.games>0).map(p=>{const x=presentPlayer(p);return {id:x.player_key,name:x.current_name,icon:x.avatar_url,detail:`${x.games} 局`};});
  return S.heroes.map(x=>({id:String(x.hero_id),name:x.hero_name,icon:x.hero_icon,detail:`${x.picks} P`}));
}
function dqName(kind,id){return dqItems(kind).find(x=>x.id===id)?.name||id;}
function dqLabel(i){return i===0?"左方":"右方";}
function dqModeControl(excluded,onChange){
  const group=document.createElement("div");group.className="dq-mode-control";group.setAttribute("role","group");group.setAttribute("aria-label","筛选方式");
  group.innerHTML='<button type="button" data-exclude="false">包含</button><button type="button" data-exclude="true">排除</button>';
  group.refresh=()=>$$('button',group).forEach(b=>b.setAttribute("aria-pressed",String((b.dataset.exclude==="true")===excluded())));
  $$('button',group).forEach(b=>b.onclick=()=>{onChange(b.dataset.exclude==="true");group.refresh();});group.refresh();return group;
}
function dqScopePicker(key,label,nodes){
  const details=document.createElement("details");details.className="dq-picker dq-scope-picker";details.id="dq-scope-"+key;
  details.innerHTML=`<summary aria-label="筛选${label}"><span class="dq-scope-label">${label}</span><span class="dq-scope-state"></span><span class="dq-chevron" aria-hidden="true"></span></summary><div class="dq-pop dq-scope-pop"></div>`;
  const pop=$(".dq-pop",details);
  const fields=document.createElement("div");fields.className="dq-scope-fields";nodes.forEach(n=>fields.append(n));pop.append(fields);
  if(key!=="duration"){const done=document.createElement("button");done.className="dq-scope-done";done.type="button";done.textContent="完成";done.onclick=()=>details.open=false;pop.append(done);}
  details.addEventListener("toggle",()=>{if(details.open)$$('.dq-picker[open]').forEach(d=>{if(d!==details)d.open=false;});});
  details._paint=()=>{
    const s=DQ.shared;
    const value=key==="year"?(s.year_from||s.year_to?`${s.year_from||"最早"} — ${s.year_to||"至今"}`:""):key==="bo"?s.bo.map(n=>"BO"+n).join(" / "):(s.duration_min||s.duration_max?`${s.duration_min||"不限"} — ${s.duration_max||"不限"}`:"");
    $(".dq-scope-label",details).textContent=value||label;
    $(".dq-scope-state",details).textContent="";
    details.classList.remove("is-excluding");details.classList.toggle("has-selection",!!value);
  };
  details._paint();return details;
}
function dqScopeVisibility(){
  $("#dq-scope-bo").hidden=DQ.view!=="game";$("#dq-scope-duration").hidden=DQ.view==="game";
  $("#dq-bo").hidden=DQ.view!=="game";$("#dq-duration").hidden=DQ.view==="game";
}
function dqFacetParams(kind,index){
  const sides=dqQuerySides();
  if(index!==null){sides[index]={...sides[index],enabled:true,[kind]:[]};}
  const p={kind,side:index??0,left:JSON.stringify(sides[0]),right:JSON.stringify(sides[1])};
  if(kind!=="league"&&DQ.shared.league.length)p.league=DQ.shared.league.join(",");
  for(const k of ["year_from","year_to","duration_min","duration_max"])if(DQ.shared[k]&&(!k.startsWith("duration_")||DQ.view!=="game"))p[k]=DQ.shared[k];
  if(DQ.view==="game"&&DQ.shared.bo.length)p.bo=DQ.shared.bo.join(",");
  return p;
}
function dqPicker(kind,index=null){
  const data=index===null?DQ.shared:DQ.sides[index],label={league:"赛事",team:"战队",player:"选手",hero:"英雄"}[kind];
  const details=document.createElement("details");details.className="dq-picker";details.dataset.kind=kind;
  details.innerHTML=`<summary aria-label="${index===null?"":dqLabel(index)}筛选${label}"><span>${label}</span><span class="dq-picked-count"></span><span class="dq-chevron" aria-hidden="true"></span></summary><div class="dq-pop"><div class="dq-filter-mode"><button type="button" aria-pressed="false">包含所选</button></div><input aria-label="搜索${index===null?"":dqLabel(index)}${label}" placeholder="搜索${label}…"><div class="dq-options"></div></div>`;
  const getExcluded=()=>index===null?[]:data.excludeIds[kind];
  const modeKey=`${index===null?"shared":index}:${kind}`;
  const mode=index===null?null:dqModeControl(()=>DQ.selectionModes[modeKey]===true,value=>{DQ.selectionModes[modeKey]=value;mode.refresh();});
  if(mode){$(".dq-filter-mode",details).replaceChildren(mode);}
  else $(".dq-filter-mode",details).remove();
  let facetKey="",facetData=null,pendingKey="",facetVersion=0;
  const load=async(params,key)=>{
    pendingKey=key;const version=++facetVersion;
    try{
      const result=await api("/data-options",params);
      if(version!==facetVersion||!details.isConnected)return;
      facetKey=key;facetData=new Map(result.options.map(x=>[x.id,x]));pendingKey="";paint();
    }catch(e){
      if(version!==facetVersion||!details.isConnected)return;
      pendingKey="";const list=$(".dq-options",details);list.replaceChildren();
      const retry=document.createElement("button");retry.type="button";retry.textContent="候选项加载失败，点击重试";retry.onclick=()=>{facetKey="";paint();};list.appendChild(retry);
    }
  };
  const paint=()=>{
    const params=dqFacetParams(kind,index),key=JSON.stringify(params);
    if(facetKey!==key){
      $(".dq-options",details).innerHTML='<span class="dq-empty" role="status">正在筛选候选项…</span>';
      if(pendingKey!==key)load(params,key);
      return;
    }
    const query=$("input",details).value.trim().toLowerCase();
    let items=dqItems(kind).filter(x=>facetData.has(x.id)||data[kind].includes(x.id)||getExcluded().includes(x.id)).map(x=>{
      const facet=facetData.get(x.id);
      return {...x,detail:`${facet?.games||0} 局`,aliases:(facet?.names||[]).join(" ")};
    });
    items.sort((a,b)=>(facetData.get(b.id)?.games||0)-(facetData.get(a.id)?.games||0));
    if(kind==="league"&&data.league.includes("__kpl__"))items=items.filter(x=>x.id==="__kpl__"||isKplLeague(S.meta.leagues.find(l=>l.league_id===x.id)));
    items=items.filter(x=>`${x.name} ${x.aliases} ${x.detail||""}`.toLowerCase().includes(query));
    const list=$(".dq-options",details);list.replaceChildren();
    for(const item of items.slice(0,100)){
      const excluded=getExcluded(),included=data[kind].includes(item.id),isExcluded=excluded.includes(item.id),selected=included||isExcluded;
      const button=document.createElement("button");button.type="button";button.setAttribute("role","checkbox");button.setAttribute("aria-checked",String(selected));button.classList.toggle("is-excluding",isExcluded);
      button.innerHTML=`<span class="dq-tick">${selected?(isExcluded?"−":"✓"):""}</span>${item.icon?`<img src="${esc(item.icon)}" alt="" loading="lazy">`:""}<span>${esc(item.name)}</span><small>${esc(item.detail||"")}</small>`;
      button.onclick=()=>{
        const excludedNow=getExcluded(),at=data[kind].indexOf(item.id),exAt=excludedNow.indexOf(item.id);
        if(at>=0)data[kind].splice(at,1);else if(exAt>=0)excludedNow.splice(exAt,1);
        else if(index!==null&&DQ.selectionModes[modeKey])excludedNow.push(item.id);else data[kind].push(item.id);
        dqChange();paint();
      };
      list.appendChild(button);
    }
    if(!items.length)list.innerHTML=`<span class="dq-empty">${query?"无匹配":"当前条件下无候选"}</span>`;
    else if(items.length>100){const hint=document.createElement("small");hint.className="dq-empty";hint.textContent="输入名称查找更多";list.appendChild(hint);}
  };
  details._paint=()=>{const n=data[kind].length,excludedCount=getExcluded().length;$(".dq-picked-count",details).textContent=n||excludedCount?`${n?`+${n}`:""}${n&&excludedCount?" · ":""}${excludedCount?`−${excludedCount}`:""}`:"";mode?.refresh();details.classList.toggle("is-excluding",excludedCount>0&&n===0);if(details.open)paint();};
  details.addEventListener("toggle",()=>{if(details.open){$$(".dq-picker[open]").forEach(d=>{if(d!==details)d.open=false;});paint();$("input",details).focus();}});
  $("input",details).oninput=paint;details._paint();return details;
}
function dqSideMarkup(i){
  const s=DQ.sides[i];
  return `<section class="dq-side${s.enabled?"":" is-disabled"}" data-side="${i}">
    <header><b>${dqLabel(i)}</b><label><input type="checkbox" role="switch" aria-label="启用${dqLabel(i)}" ${s.enabled?"checked":""}>启用</label></header>
    <div class="dq-side-idle"><span>添加对手</span><small>启用右方，查看交手记录</small></div>
    <fieldset ${s.enabled?"":"disabled"}><div class="dq-entity-tools" id="dq-tools-${i}"></div><div class="dq-selections" id="dq-selections-${i}"></div>
    <div class="dq-side-options"><label>阵营<select aria-label="${dqLabel(i)}阵营"><option value="">任意</option><option value="1">蓝方</option><option value="2">红方</option></select></label><span id="dq-bp-${i}"></span></div></fieldset></section>`;
}
function dqRefreshBPControls(){
  DQ.sides.forEach((s,i)=>{
    const box=$(`#dq-bp-${i}`);if(!box)return;
    if(DQ.view!=="hero"){box.replaceChildren();return;}
    box.innerHTML=`<label>英雄 BP<select aria-label="${dqLabel(i)}英雄BP性质"><option value="pick">选用</option><option value="ban">禁用</option><option value="any">选用 + 禁用</option><optgroup label="排除"><option value="exclude:pick">排除选用</option><option value="exclude:ban">排除禁用</option></optgroup></select></label>`;
    const bp=$("select",box);bp.value=(s.exclude.bp&&s.bp!=="any"?"exclude:":"")+s.bp;
    bp.onchange=()=>{s.exclude.bp=bp.value.startsWith("exclude:");s.bp=bp.value.replace("exclude:","");dqChange();};
  });
}
function dqChips(){
  DQ.sides.forEach((s,i)=>{
    const section=$(`[data-side="${i}"]`);section.classList.toggle("is-disabled",!s.enabled);$("fieldset",section).disabled=!s.enabled;
    $(`#dq-tools-${i} .dq-picker[data-kind="player"]`).hidden=DQ.view==="game";
    $(`#dq-tools-${i} .dq-picker[data-kind="hero"]`).hidden=DQ.view==="game";
    $(`.dq-side-options label`,section).hidden=DQ.view==="game";
    const box=$(`#dq-selections-${i}`);box.replaceChildren();
    for(const kind of ["team","player","hero"]){
      for(const id of [...s[kind],...s.excludeIds[kind].filter(id=>!s[kind].includes(id))]){
        const item=dqItems(kind).find(x=>x.id===id)||{name:id};
        const excluded=s.excludeIds[kind].includes(id),chip=document.createElement("span");chip.dataset.kind=kind;chip.hidden=DQ.view==="game"&&kind!=="team";chip.className="dq-chip"+(excluded?" is-excluding":"");
        chip.innerHTML=`${item.icon?`<img src="${esc(item.icon)}" alt="">`:""}<span>${esc(item.name)}</span><button type="button" aria-label="移除${dqLabel(i)}${esc(item.name)}">×</button>`;
        if(excluded){const mark=document.createElement("small");mark.className="dq-exclude-mark";mark.textContent="排除";chip.prepend(mark);}
        $("button",chip).onclick=()=>{s[kind]=s[kind].filter(x=>x!==id);s.excludeIds[kind]=s.excludeIds[kind].filter(x=>x!==id);dqChange();};box.appendChild(chip);
      }
    }
    box.classList.toggle("is-empty",![...box.children].some(chip=>!chip.hidden));
  });
  const box=$("#dq-scope-chips");box.replaceChildren();
  for(const id of DQ.shared.league){const b=document.createElement("button");b.type="button";b.className="dq-scope-chip";b.textContent=dqName("league",id)+" ×";b.onclick=()=>{const at=DQ.shared.league.indexOf(id);if(at>=0)DQ.shared.league.splice(at,1);dqChange();};box.appendChild(b);}
  $$(".dq-picker").forEach(d=>d._paint?.());
  $$("[data-dq-bo]").forEach(b=>b.setAttribute("aria-pressed",String(DQ.shared.bo.includes(b.dataset.dqBo))));
  $$("[data-dq-view]").forEach(b=>{b.classList.toggle("on",b.dataset.dqView===DQ.view);b.setAttribute("aria-pressed",String(b.dataset.dqView===DQ.view));});
}
function dqChange(){
  if(DQ.shared.league.includes("__kpl__"))DQ.shared.league=DQ.shared.league.filter(id=>id==="__kpl__"||isKplLeague(S.meta.leagues.find(l=>l.league_id===id)));
  DQ.page=1;dqChips();dqLoad();
}
async function renderDuelData(query){
  await ensureFilters();dqParse(query);
  if(DQ.view!=="hero")DQ.sides.forEach(s=>s.bp="pick");
  $("#app").innerHTML=`<div class="pagehead"><h1>比赛数据</h1></div><div class="query-views" aria-label="查询类型">${[["game","比赛"],["player","选手表现"],["hero","英雄 BP"]].map(([key,name])=>`<button type="button" data-dq-view="${key}">${name}</button>`).join("")}</div><section class="dq-builder"><div class="dq-common"><div id="dq-league-picker"></div><select class="sel" id="dq-year-from" aria-label="起始年"><option value="">起始年</option>${S.meta.years.map(x=>`<option value="${x.year}">${x.year}</option>`).join("")}</select><select class="sel" id="dq-year-to" aria-label="截止年"><option value="">截止年</option>${S.meta.years.map(x=>`<option value="${x.year}">${x.year}</option>`).join("")}</select><div class="dq-bo" id="dq-bo" role="group" aria-label="大场赛制"><span>赛制</span>${[1,3,5,7,9].map(n=>`<button type="button" data-dq-bo="${n}" aria-pressed="false">BO${n}</button>`).join("")}</div><form class="dq-duration" id="dq-duration" aria-label="筛选小局时长"><span>游戏时长</span><input id="dq-duration-min" aria-label="最短游戏时长" placeholder="最短 分:秒" inputmode="decimal"><span>—</span><input id="dq-duration-max" aria-label="最长游戏时长" placeholder="最长 分:秒" inputmode="decimal"><button type="submit">筛选</button></form><button type="button" class="query-clear" id="dq-clear">清空</button></div><div id="dq-scope-chips"></div><div class="dq-sides">${dqSideMarkup(0)}${dqSideMarkup(1)}</div></section><section id="dq-compare" class="dq-compare" aria-label="胜率比较"></section><div class="query-results"><p id="dq-description"></p><div class="sumbar" id="dq-count"></div><span id="dq-status" role="status"></span></div><div class="tblwrap" id="dq-table"></div>`;
  $("#dq-league-picker").appendChild(dqPicker("league"));
  const mountScope=(key,label,nodes)=>{const slot=document.createElement("span");nodes[0].before(slot);slot.replaceWith(dqScopePicker(key,label,nodes));};
  mountScope("year","年份",[$("#dq-year-from"),$("#dq-year-to")]);
  mountScope("bo","赛制",[$("#dq-bo")]);
  mountScope("duration","游戏时长",[$("#dq-duration")]);
  DQ.sides.forEach((s,i)=>{
    for(const kind of ["team","player","hero"])$(`#dq-tools-${i}`).appendChild(dqPicker(kind,i));
    const section=$(`[data-side="${i}"]`);
    $("input[role=switch]",section).onchange=e=>{s.enabled=e.target.checked;dqChange();};
    const camp=$(`select[aria-label="${dqLabel(i)}阵营"]`);camp.value=s.camp;camp.onchange=()=>{s.exclude.camp=false;s.camp=camp.value;dqChange();};
  });
  dqRefreshBPControls();
  dqScopeVisibility();
  $$("[data-dq-bo]").forEach(button=>button.onclick=()=>{const bo=button.dataset.dqBo,at=DQ.shared.bo.indexOf(bo);if(at<0)DQ.shared.bo.push(bo);else DQ.shared.bo.splice(at,1);dqChange();});
  const durationForm=$("#dq-duration");durationForm.hidden=DQ.view==="game";
  for(const bound of ["min","max"]){const input=$("#dq-duration-"+bound);input.value=DQ.shared["duration_"+bound];input.oninput=()=>input.setCustomValidity("");}
  durationForm.onsubmit=e=>{
    e.preventDefault();
    const inputs=["min","max"].map(b=>$("#dq-duration-"+b));
    const seconds=value=>{if(!value)return null;if(/^\d+(?:\.\d+)?$/.test(value))return Number(value)*60;if(/^\d+:[0-5]\d$/.test(value)){const [m,s]=value.split(":").map(Number);return m*60+s;}return NaN;};
    const values=inputs.map(input=>input.value.trim()),times=values.map(seconds);
    for(let i=0;i<2;i++){inputs[i].setCustomValidity(Number.isNaN(times[i])?"请输入分钟数或分:秒，例如 15 或 15:30":"");if(!inputs[i].reportValidity())return;}
    if(times[0]!=null&&times[1]!=null&&times[0]>times[1]){inputs[1].setCustomValidity("最长时长不能小于最短时长");inputs[1].reportValidity();return;}
    DQ.shared.duration_min=values[0];DQ.shared.duration_max=values[1];$("#dq-scope-duration").open=false;dqChange();
  };
  for(const [id,key] of [["dq-year-from","year_from"],["dq-year-to","year_to"]]){const input=$("#"+id);input.value=DQ.shared[key];input.onchange=()=>{DQ.shared[key]=input.value;dqChange();};}
  $$("[data-dq-view]").forEach(b=>b.onclick=()=>{DQ.view=b.dataset.dqView;if(DQ.view!=="hero")DQ.sides.forEach(s=>s.bp="pick");dqRefreshBPControls();dqScopeVisibility();dqChange();});
  $("#dq-clear").onclick=()=>{const view=DQ.view;DQ.shared={bo:[],league:[],year_from:"",year_to:"",duration_min:"",duration_max:""};DQ.sides=[dqBlankSide(true),dqBlankSide(false)];DQ.selectionModes={};DQ.page=1;dqSync();renderDuelData(location.hash.split("?")[1]);DQ.view=view;};
  dqChips();await dqLoad();
}
function dqSideName(i){const s=DQ.sides[i],parts=[s.team.map(x=>dqName("team",x)).join(" / ")];if(DQ.view!=="game")parts.push(s.player.map(x=>dqName("player",x)).join(" / "),s.hero.map(x=>dqName("hero",x)).join(" / "));return parts.filter(Boolean).join(" · ")||dqLabel(i)+"不限对象";}
function dqComparison(data){
  const both=DQ.sides.every(s=>s.enabled);
  const compare=$("#dq-compare");
  compare.classList.toggle("is-single",!both);
  compare.hidden=!DQ.sides.some(s=>s.enabled&&(DQ.view==="game"?s.team.length:(s.team.length||s.player.length||s.hero.length||s.camp)));
  $("#dq-description").textContent=(DQ.shared.league.length?DQ.shared.league.map(x=>dqName("league",x)).join(" / ")+" · ":"")+(both?dqSideName(0)+" 对战 "+dqSideName(1):DQ.sides.map((s,i)=>s.enabled?dqSideName(i):"").filter(Boolean).join(""));
  $("#dq-compare").innerHTML=data.stats.map((s,i)=>{
    if(!s.enabled)return "";
    const big=DQ.view==="game",rate=big?s.match_winrate:s.winrate,wins=big?s.match_wins:s.wins,known=big?s.known_matches:s.known_games;
    const bp=DQ.view==="hero"?DQ.sides[i].bp:"pick";
    const label=big?"大场胜率":DQ.view==="hero"?(bp==="ban"?"禁用方胜率":bp==="any"?"选用 / 禁用胜率":"选用胜率"):"小局胜率";
    const resultUnit=DQ.view==="hero"?(bp==="ban"?"场禁用局":bp==="any"?"场选用或禁用局":"场选用局"):big?"场":"场已知结果";
    return `<div class="dq-metric"><div class="dq-metric-title">${dqLabel(i)}<span>${esc(dqSideName(i))}</span></div><div class="dq-metric-values"><div><span>${label}</span><strong>${rate==null?"—":rate.toFixed(1)+"%"}</strong><small>${wins} 胜 / ${known} ${resultUnit}</small></div>${big?"":`<div><span>KDA</span><strong>${s.kda??"—"}</strong><small>${s.stat_rows} 条有效统计</small></div>`}</div><div class="dq-winbar"><i style="width:${rate??0}%"></i></div></div>`;
  }).join("");
}
async function dqLoad(){
  if(DQ_PLAYER_SORT_KEYS.includes(DQ.smallSort)&&!DQ.sides.some(s=>s.enabled&&s.player.length)){DQ.smallSort="date";DQ.smallOrder="desc";}
  const request=++DQ.request,nav=navigationId;dqSync();const hideGameSummary=true;$("#dq-description").hidden=hideGameSummary;$("#dq-description").style.display=hideGameSummary?"none":"";$("#dq-count").hidden=hideGameSummary;$("#dq-count").style.display=hideGameSummary?"none":"";$("#dq-status").textContent="正在查询…";$("#dq-table").setAttribute("aria-busy","true");$("#dq-table").innerHTML='<div class="empty2" role="status">正在载入统计结果…</div>';
  try{
  const data=await api("/data-query",dqParams(true));if(request!==DQ.request||nav!==navigationId)return;
    if(!data.rows.length&&DQ.page>1){DQ.page=1;return dqLoad();}
    mergeHeroes(data.heroes);dqComparison(data);$("#dq-count").textContent=`${fmtNum(data.total)} ${DQ.view==="game"?"大场":"小局"}`;dqTable(data);
  }catch(e){if(request===DQ.request&&nav===navigationId)$("#dq-table").innerHTML=`<div class="empty2">${esc(e.message)}</div>`;}
  finally{if(request===DQ.request&&nav===navigationId){$("#dq-status").textContent="";$("#dq-table").removeAttribute("aria-busy");}}
}
function dqTeam(id,name,icon){const t=S.teams.find(x=>x.team_id===id);icon=icon||t?.icon;return `<a class="tm" href="#/team/${encodeURIComponent(id)}">${icon?`<img src="${esc(icon)}" alt="">`:""}${esc(name)}</a>`;}
function dqPlayerWithTeam(r){
  const own=r.camp===1?1:2,tid=r[`team${own}_id`],name=r[`team${own}_name`],icon=r[`team${own}_icon`];
  const player=r.player_key?`<a href="#/player/${encodeURIComponent(r.player_key)}">${esc(r.player_name||r.player_key)}</a>`:`<span class="dq-no-player">战队禁用</span>`;
  return `<div class="dq-player-cell">${player}${tid?`<a class="dq-row-team" href="#/team/${encodeURIComponent(tid)}">${icon?`<img src="${esc(icon)}" alt="">`:""}${esc(name||tid)}</a>`:`<small class="dq-row-team">战队未知</small>`}</div>`;
}
function dqOpponent(r){const own=r.camp===1?1:2,opp=own===1?2:1;return dqTeam(r[`team${opp}_id`],r[`team${opp}_name`],r[`team${opp}_icon`]);}
function dqOutcome(won){return `<span class="dq-outcome ${won===true?"is-win":won===false?"is-loss":""}">${won==null?"—":won?"胜":"负"}</span>`;}
function dqCamp(camp){return `<span class="tag ${camp===1?"blue-side":"red-side"}">${camp===1?"蓝方":camp===2?"红方":"—"}</span>`;}
function dqNormalizeGameRow(row){
  const all=(row.perspectives||[]).flatMap(p=>p.camps||[]);
  const blue=all.find(c=>c.camp===1),red=all.find(c=>c.camp===2);
  if(!blue||!red)return row;
  const firstCamp=row.perspectives?.[0]?.camps?.[0]?.camp;
  // The query backend may put the selected perspective first. Cards always
  // keep blue on the left and red on the right, independent of search side.
  const reversed=firstCamp===2;
  const blueWon=[1,2].includes(row.winner_camp)?row.winner_camp===1:(row.won==null?null:reversed?!row.won:row.won);
  return {...row,perspectives:[{camps:[blue]},{camps:[red]}],
    score1:reversed?row.score2:row.score1,score2:reversed?row.score1:row.score2,
    winner_camp:blueWon==null?null:blueWon?1:2,won:blueWon};
}
function dqCardParty(c,view){
  if(!c)return "";
  const selectedPlayers=new Set(DQ.sides.filter(s=>s.enabled).flatMap(s=>s.player));
  const players=(c.players||[]).filter(p=>!selectedPlayers.size||selectedPlayers.has(p.player_key)).map(p=>{
    const h=heroOf(p.hero_id),name=esc(p.player_name||p.player_key||"未收录选手");
    const portrait=p.hero_id&&h.icon?`<span class="sg-hero-portrait" title="${esc(h.name)}"><img src="${esc(h.icon)}" alt="${esc(h.name)}"></span>`:"";
    return `<span class="sg-player ${portrait?"with-portrait":""}">${portrait}<span class="sg-player-info">${p.player_key?`<span>${name}</span>`:name}${p.hero_id?`<small><span>${esc(h.name)}</span></small>`:""}</span><b>${fmtKDA(p)}</b></span>`;
  }).join("");
  const bp="";
  if(!players&&!bp)return "";
  const hasHero=(c.players||[]).some(p=>p.hero_id)||!!bp;
  return `<div class="sg-party ${c.camp===1?"is-blue":"is-red"} ${hasHero?"has-hero":"no-hero"}">${players?`<div class="sg-players">${players}</div>`:""}${bp?`<div class="sg-bp-list">${bp}</div>`:""}</div>`;
}
function dqFullBP(r){
  const selectedHeroes=new Set(DQ.sides.filter(s=>s.enabled).flatMap(s=>s.hero).map(String));
  const selectedPlayers=new Set(DQ.sides.filter(s=>s.enabled).flatMap(s=>s.player));
  const highlights=new Set();
  for(const perspective of r.perspectives||[])for(const c of perspective.camps||[]){
    for(const h of c.bp||[])if(selectedHeroes.has(String(h.hero_id)))highlights.add(`${c.camp}:${Number(h.is_ban)}:${h.hero_id}`);
    for(const p of c.players||[])if(selectedPlayers.has(p.player_key)&&p.hero_id)highlights.add(`${c.camp}:0:${p.hero_id}`);
  }
  return `<div class="sg-full-bp">${[1,2].map(camp=>`<div class="sg-bp-camp">${[1,0].map(ban=>{
    const heroes=(r.full_bp||[]).filter(h=>h.camp===camp&&Number(h.is_ban)===ban);
    return `<div class="sg-bp-line"><small>${ban?"禁用":"选用"}</small><span>${heroes.length?heroes.map(x=>{const h=heroOf(x.hero_id),highlight=highlights.has(`${camp}:${ban}:${x.hero_id}`);return `<span class="sg-bp ${ban?"is-ban":""}${highlight?" is-highlighted":""}" title="${esc(h.name)} · ${ban?"禁用":"选用"}${highlight?" · 筛选命中":""}">${h.icon?`<img src="${esc(h.icon)}" alt="${esc(h.name)}">`:esc(h.name)}</span>`;}).join(""):'<i class="sg-empty">—</i>'}</span></div>`;
  }).join("")}</div>`).join("")}</div>`;
}
function dqSmallGameCard(r,view,showPerformance=false){
  const blue=r.perspectives?.[0]?.camps?.find(c=>c.camp===1),red=r.perspectives?.[1]?.camps?.find(c=>c.camp===2);
  const team=(c)=>{if(!c)return '<span class="sg-team sg-empty">—</span>';const icon=c.team_icon||S.teams.find(t=>String(t.team_id)===String(c.team_id))?.icon||"";return `<span class="sg-team camp-${c.camp===1?"blue":"red"} ${r.winner_camp===c.camp?"is-winner":r.winner_camp?"is-loser":""}">${icon?`<img src="${esc(icon)}" alt="">`:""}<b>${esc(c.team_name||c.team_id||"队伍未收录")}</b></span>`;};
  const score=`<strong class="sg-score"><b class="${r.winner_camp===1?"is-win":r.winner_camp===2?"is-loss":""}">${r.score1??"—"}</b><i>:</i><b class="${r.winner_camp===2?"is-win":r.winner_camp===1?"is-loss":""}">${r.score2??"—"}</b></strong>`;
  const blueInfo=dqCardParty(blue,view),redInfo=dqCardParty(red,view),detailCount=Number(!!blueInfo)+Number(!!redInfo);
  const detailLayout=detailCount===0?"no-details":detailCount===1?"one-detail":"two-details";
  const event=eventMark(leagueIconOf(r.league_id,r.league_name),r.league_name,"event-mark-inline");
  const performanceParts=[blueInfo,redInfo].filter(Boolean);
  const performance=showPerformance&&performanceParts.length?`<span class="sg-performance sg-performance-${performanceParts.length===1?"one":"two"}">${performanceParts.join("")}</span>`:"";
  return `<a class="small-game-card sg-query-row sg-${detailLayout}${view==="hero"?" sg-with-bp":""}${showPerformance?" sg-has-performance":""}" href="#/game/${encodeURIComponent(r.game_id)}" title="查看逐局详情"><span class="sg-date">${esc(r.date||"日期未收录")}</span><span class="sg-teams">${team(blue)}${score}${team(red)}</span>${performance}<span class="sg-event">${event}<span>${esc(r.league_name||"赛事未收录")}</span></span>${view==="hero"?dqFullBP(r):""}<span class="sg-duration">${r.duration_sec?fmtDur(r.duration_sec):"—"}</span>${r.score_partial?'<small class="sg-partial">人头统计不完整</small>':""}</a>`;
}
function dqPerspectiveCell(r,index,view){
  const perspective=r.perspectives?.[index],camps=perspective?.camps||[];
  if(!camps.length)return '<span class="dq-empty">—</span>';
  const active=DQ.sides.map((s,i)=>s.enabled?i:-1).filter(i=>i>=0);
  const side=active.length===1? (index===0?DQ.sides[active[0]]:null):DQ.sides[index];
  const showDetails=side?.enabled&&(side.player.length||side.hero.length);
  return `<div class="dq-match-party">${camps.map(c=>{
    const team=dqTeam(c.team_id,c.team_name,c.team_icon),roster=showDetails?(c.players||[]).filter(p=>(!side.player.length||side.player.includes(p.player_key))&&(!side.hero.length||side.hero.includes(String(p.hero_id)))):[];
    const lines=roster.map(p=>{const h=heroOf(p.hero_id);return `<div class="dq-match-player"><span class="dq-match-player-name"><a href="#/player/${encodeURIComponent(p.player_key)}">${esc(p.player_name||p.player_key)}</a>${p.hero_id?`<span class="dq-match-hero">${h.icon?`<img src="${esc(h.icon)}" alt="">`:""}<a href="#/hero/${p.hero_id}">${esc(h.name)}</a></span>`:""}</span><span class="mono">${fmtKDA(p)}</span></div>`;}).join("");
    const bp=view==="hero"&&showDetails?(c.bp||[]).filter(x=>side.hero.length?side.hero.includes(String(x.hero_id)):x.player&&side.player.includes(x.player.player_key)).map(x=>{const h=heroOf(x.hero_id);return `<span class="dq-match-bp ${x.is_ban?"is-ban":"is-pick"}" title="${x.is_ban?"禁用":"选用"} · ${esc(h.name)}">${h.icon?`<img src="${esc(h.icon)}" alt="">`:""}<i>${x.is_ban?"禁":"选"}</i></span>`;}).join(""):"";
    return `<div class="dq-match-team">${team}${dqCamp(c.camp)}</div>${lines?`<div class="dq-match-roster">${lines}</div>`:""}${bp?`<div class="dq-match-bp-list">${bp}</div>`:""}`;
  }).join("")}</div>`;
}
function dqTable(data){
  if(DQ.view!=="game")data={...data,rows:data.rows.map(dqNormalizeGameRow)};
  const box=$("#dq-table");if(!data.rows.length){box.innerHTML='<div class="empty2">没有匹配记录，请调整双方条件；启用两栏时只查询双方交手。</div>';return;}
  let heads,rows;
  if(DQ.view==="game"){
    rows=data.rows.map(r=>bigMatchRow({date:r.date,team1Id:r.team1_id,team1Name:r.team1_name,score1:r.score1,
      team2Id:r.team2_id,team2Name:r.team2_name,score2:r.score2,leagueId:r.league_id,leagueName:r.league_name,
      gameId:r.game_id,durationSec:r.total_duration_sec,winCamp:r.complete&&r.score1!==r.score2?(r.score1>r.score2?1:2):null})).join("");
  }else{
    const showPerformance=DQ.sides.some(s=>s.enabled&&s.player.length);
    rows=data.rows.map(r=>dqSmallGameCard(r,DQ.view,showPerformance)).join("");
    const headerClass=`small-game-head sg-head-${DQ.view}${showPerformance?" has-performance":""}`;
    const matchupHead=dqSmallSortGroup("对阵双方",[["winner_kills","胜方击杀"],["loser_kills","败方击杀"],["total_kills","总击杀"],["kill_diff","击杀差"]]);
    const performanceHead=showPerformance?dqSmallSortGroup("选手表现",[["kills","击杀"],["deaths","死亡"],["assists","助攻"],["kda","KDA"]]):"";
    const header=`<div class="${headerClass}"><span>${dqSmallSortHeader("date","时间")}</span>${matchupHead}${performanceHead}<span>赛事</span>${DQ.view==="hero"?"<span>英雄 BP</span>":""}<span>${dqSmallSortHeader("duration","游戏时长")}</span></div>`;
    box.innerHTML=`<div class="small-game-scroll">${header}<div class="small-game-list">${rows}</div></div>${pagerBar(data.total,DQ.size,DQ.page,[25,50,100,200])}`;
  }
  if(DQ.view==="game")box.innerHTML=`<div class="duel-match-scroll"><div class="duel-match-head"><span>${dqMatchSortHeader("date","时间")}</span><span>对阵双方</span><span>赛事</span><span>${dqMatchSortHeader("duration","总游戏时长")}</span></div><div class="big-match-list duel-big-match-list">${rows}</div></div>${pagerBar(data.total,DQ.size,DQ.page,[25,50,100,200])}`;
  if(DQ.view==="game")$$('[data-match-sort]',box).forEach(button=>button.onclick=()=>{const key=button.dataset.matchSort;DQ.matchOrder=DQ.matchSort===key?(DQ.matchOrder==="asc"?"desc":"asc"):(key==="date"?"desc":"asc");DQ.matchSort=key;DQ.page=1;dqLoad();});
  if(DQ.view!=="game")$$('[data-small-sort]',box).forEach(button=>button.onclick=()=>{const key=button.dataset.smallSort;DQ.smallOrder=DQ.smallSort===key?(DQ.smallOrder==="asc"?"desc":"asc"):(key==="duration"?"asc":"desc");DQ.smallSort=key;DQ.page=1;dqLoad();});
  wirePager(box,data.total,DQ.size,DQ.page,p=>{DQ.page=p;dqLoad();},n=>{DQ.size=n;DQ.page=1;dqLoad();});
}
function dqMatchSortHeader(key,label){
  const active=DQ.matchSort===key;
  const direction=active?DQ.matchOrder:"";
  return `<button type="button" class="dq-match-sort-button${active?` is-${direction}`:""}" data-match-sort="${key}" aria-label="按${label}${direction==="asc"?"升序":"降序"}排序" aria-sort="${active?(direction==="asc"?"ascending":"descending"):"none"}"><span>${label}</span><svg class="dq-sort-icon" viewBox="0 0 12 18" aria-hidden="true"><path class="sort-up" d="M6 2 1 8h10L6 2Z"/><path class="sort-down" d="m6 16 5-6H1l5 6Z"/></svg></button>`;
}
function dqSmallSortHeader(key,label){
  const active=DQ.smallSort===key,direction=active?DQ.smallOrder:(key==="duration"?"asc":"desc");
  return `<button type="button" class="dq-match-sort-button${active?` is-${direction}`:""}" data-small-sort="${key}" aria-label="按${label}${direction==="asc"?"升序":"降序"}排序" aria-sort="${active?(direction==="asc"?"ascending":"descending"):"none"}"><span>${label}</span><svg class="dq-sort-icon" viewBox="0 0 12 18" aria-hidden="true"><path class="sort-up${active&&direction==="asc"?" is-active":""}" d="M6 2 1 8h10L6 2Z"/><path class="sort-down${active&&direction==="desc"?" is-active":""}" d="m6 16 5-6H1l5 6Z"/></svg></button>`;
}
function dqSmallSortGroup(label,items){
  return `<span class="sg-head-group"><span class="sg-head-title">${label}</span><span class="sg-head-sorts">${items.map(([key,name])=>dqSmallSortHeader(key,name)).join("")}</span></span>`;
}
document.addEventListener("click",e=>$$(".dq-picker[open]").forEach(d=>{if(!d.contains(e.target))d.open=false;}));

