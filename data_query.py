"""Read-only two-party data search. Camps are evidence, never inferred from slots."""
import json
import math
import time
import copy
from collections import defaultdict
from pathlib import Path


_query_core_cache={}
SMALL_SORT_KEYS={'date','duration','winner_kills','loser_kills','total_kills','kill_diff','kills','deaths','assists','kda'}


def small_game_sort_values(game,players,selected):
    """Sort by game winners and selected players, independent of card orientation."""
    camp_kills={}
    for camp in (1,2):
        own=[p for p in players if p.get('camp')==camp]
        camp_kills[camp]=(sum(p['kill_num'] for p in own)
                          if len(own)==5 and all(p.get('kill_num') is not None for p in own) else None)
    winner=game.get('winner_camp')
    both=all(v is not None for v in camp_kills.values())
    values=dict(winner_kills=camp_kills.get(winner),
                loser_kills=camp_kills.get(3-winner) if winner in (1,2) else None,
                total_kills=sum(camp_kills.values()) if both else None,
                kill_diff=abs(camp_kills[1]-camp_kills[2]) if both else None)
    selected=list({(p.get('player_key'),p.get('camp')):p for p in selected}.values())
    for key,field in (('kills','kill_num'),('deaths','death_num'),('assists','assist_num')):
        values[key]=(sum(p[field] for p in selected)
                     if selected and all(p.get(field) is not None for p in selected) else None)
    values['kda']=((values['kills']+values['assists'])/max(1,values['deaths'])
                   if all(values[k] is not None for k in ('kills','deaths','assists')) else None)
    return values


def clear_api_query_cache():
    _query_core_cache.clear()


def _query_cache_key(q):
    # Sorting and paging only change the presentation. Keep the expensive
    # matched rows and aggregate stats warm while the user browses them.
    ignored={'page','size','match_sort','match_order','small_sort','small_order'}
    return json.dumps({k:v for k,v in q.items() if k not in ignored},sort_keys=True,separators=(',',':'))


def _finish_query(con,q,view,rows,total,stats,matched_games,hero_maps):
    one=lambda k,d='':(q.get(k) or [d])[0]
    if view=='game':
        match_sort=one('match_sort','date') if one('match_sort','date') in ('date','duration') else 'date'
        match_order=one('match_order','desc') if one('match_order','desc') in ('asc','desc') else 'desc'
        value_key='date' if match_sort=='date' else 'total_duration_sec'
        known=[r for r in rows if r.get(value_key)] if match_sort=='date' else [r for r in rows if (r.get(value_key) or 0)>0]
        unknown=[r for r in rows if not r.get(value_key)] if match_sort=='date' else [r for r in rows if (r.get(value_key) or 0)<=0]
        known.sort(key=lambda r:(r.get(value_key) or (0 if match_sort=='duration' else ''),r.get('game_id') or ''),reverse=match_order=='desc')
        unknown.sort(key=lambda r:(r.get('date') or '',r.get('game_id') or ''),reverse=True)
        rows=known+unknown
    else:
        small_sort=one('small_sort','date') if one('small_sort','date') in SMALL_SORT_KEYS else 'date'
        small_order=one('small_order','desc') if one('small_order','desc') in ('asc','desc') else 'desc'
        def sort_value(row):
            if small_sort=='date':return row.get('date') or None
            if small_sort=='duration':return row.get('duration_sec') if (row.get('duration_sec') or 0)>0 else None
            return row.get('sort_values',{}).get(small_sort)
        known=[r for r in rows if sort_value(r) is not None]
        unknown=[r for r in rows if sort_value(r) is None]
        known.sort(key=lambda r:(sort_value(r),r.get('date') or '',r.get('game_id') or ''),reverse=small_order=='desc')
        # Missing statistics stay last in either direction; zero is a valid statistic.
        unknown.sort(key=lambda r:(r.get('date') or '',r.get('game_id') or ''),reverse=True)
        rows=known+unknown
    page=max(1,int(one('page','1')));size=min(200,max(5,int(one('size','50'))))
    rows=copy.deepcopy(rows[(page-1)*size:page*size])
    if view=='hero' and rows:
        page_ids=[r['game_id'] for r in rows]
        full_bp=defaultdict(list)
        for h in con.execute('SELECT game_id,camp,hero_id,is_ban,slot FROM game_heroes WHERE game_id IN ('+
                             ','.join('?' for _ in page_ids)+') ORDER BY camp,is_ban DESC,slot',page_ids):
            full_bp[h['game_id']].append(dict(h))
        for row in rows:row['full_bp']=full_bp[row['game_id']]
    current_icons={r['team_id']:r['icon'] for r in con.execute('SELECT team_id,icon FROM teams_all')}
    try:
        logos=json.loads((Path(__file__).parent/'data/team_history_logos.json').read_text(encoding='utf8')).get('logos',[])
    except (OSError,ValueError):logos=[]
    historical={(x.get('team_id'),x.get('name')):x.get('icon') for x in logos}
    for row in rows:
        for side in (1,2):
            tid,name=row.get(f'team{side}_id'),row.get(f'team{side}_name')
            if tid:row[f'team{side}_icon']=historical.get((tid,name)) or current_icons.get(tid,'')
        for perspective in row.get('perspectives',[]):
            for party in perspective.get('camps',[]):
                tid,name=party['team_id'],party['team_name']
                party['team_icon']=historical.get((tid,name)) or current_icons.get(tid,'')
    names,icons,_=hero_maps(con)
    return dict(view=view,rows=rows,total=total,page=page,size=size,stats=stats,matched_games=matched_games,
                heroes={str(h):dict(name=names.get(h,str(h)),icon=icons.get(h,'')) for h in {r.get('hero_id') for r in rows} if h})


def read_side(raw):
    try:
        d=json.loads(raw) if isinstance(raw,str) else raw
    except (ValueError,TypeError):
        d={}
    if not isinstance(d,dict): d={}
    out={k:list(dict.fromkeys(str(x) for x in d.get(k,[])[:30])) if isinstance(d.get(k),list) else []
         for k in ('team','player','hero','position')}
    out.update(enabled=d.get('enabled',True) is True,
               camp=str(d.get('camp','')) if str(d.get('camp','')) in ('1','2') else '',
               bp=d.get('bp') if d.get('bp') in ('pick','ban','any') else 'pick')
    exclude=d.get('exclude',{})
    if not isinstance(exclude,dict):exclude={}
    out['excludeIds']={}
    for k in ('team','player','hero'):
        values=exclude.get(k,[])
        if isinstance(values,list):out['excludeIds'][k]=list(dict.fromkeys(str(x) for x in values[:30]))
        elif values is True:out['excludeIds'][k]=list(out[k]);out[k]=[]
        else:out['excludeIds'][k]=[]
    extra=d.get('excludeIds',{})
    if isinstance(extra,dict):
        for k in ('team','player','hero'):
            if isinstance(extra.get(k),list):out['excludeIds'][k]=list(dict.fromkeys(str(x) for x in extra[k][:30]))
    # Camp is an include-only filter; ignore stale URLs carrying the old
    # exclude-camp flag. BP keeps its separate include/exclude control.
    out['exclude']={'camp':False,'bp':exclude.get('bp') is True}
    return out


def eligible(side,g,players,heroes,team_ids):
    camps=set()
    teams={x for t in side['team'] for x in team_ids(t)}
    excluded_teams={x for t in side['excludeIds']['team'] for x in team_ids(t)}
    for camp in (1,2):
        if side['camp'] and ((camp==int(side['camp'])) == side['exclude']['camp']): continue
        team=g.get(f'team{camp}_id')
        if teams and team not in teams: continue
        if excluded_teams and team in excluded_teams: continue
        ps=[p for p in players if p['camp']==camp]
        if side['player']: ps=[p for p in ps if p['player_key'] in side['player']]
        if side['excludeIds']['player']: ps=[p for p in ps if p['player_key'] not in side['excludeIds']['player']]
        if side['position']: ps=[p for p in ps if (p['position_desc'] in side['position']) != side['exclude'].get('position',False)]
        if (side['player'] or side['position']) and not ps: continue
        hs=[h for h in heroes if h['camp']==camp and (not side['hero'] or str(h['hero_id']) in side['hero'])
            and str(h['hero_id']) not in side['excludeIds']['hero']
            and (side['bp']=='any' or (bool(h['is_ban'])==(side['bp']=='ban')) != side['exclude']['bp'])]
        if side['hero']:
            if not hs: continue
            # A picked hero must be used by the selected player, not merely a teammate.
            if side['player'] or side['position']:
                hs=[h for h in hs if h['is_ban'] or any(p['hero_id']==h['hero_id'] for p in ps)]
                if not hs: continue
        camps.add(camp)
    return camps


def matched_camps(sides,g,ps,hs,team_ids):
    active=[i for i,s in enumerate(sides) if s['enabled']]
    result=[set(),set()]
    if not active:return result
    own={i:eligible(sides[i],g,ps,hs,team_ids) for i in active}
    if len(active)==1:
        result[active[0]]=own[active[0]]
    else:
        for left,right in ((1,2),(2,1)):
            if left in own[0] and right in own[1]:result[0].add(left);result[1].add(right)
    return result


def selected_players(side,ps,camps):
    return [p for p in ps if p['camp'] in camps
            and (not side['player'] or p['player_key'] in side['player'])
            and p['player_key'] not in side['excludeIds']['player']
            and (not side['position'] or (p['position_desc'] in side['position']) != side['exclude'].get('position',False))
            and (not side['hero'] or side['bp']=='ban' or str(p['hero_id']) in side['hero'])
            and str(p['hero_id']) not in side['excludeIds']['hero']]


def kda(rows):
    valid=[p for p in rows if all(p.get(k) is not None for k in ('kill_num','death_num','assist_num'))]
    return (round(sum(p['kill_num']+p['assist_num'] for p in valid)/max(1,sum(p['death_num'] for p in valid)),2)
            if valid else None),len(valid)


def series_score(games,official):
    first=games[0]
    ids=[first['team1_id'],first['team2_id']]
    score=[0,0];known=0
    for g in games:
        if g['winner_camp'] in (1,2):
            winner=g[f"team{g['winner_camp']}_id"]
            if winner in ids:score[ids.index(winner)]+=1;known+=1
    record=official.get(first['match_key'])
    complete=False
    if record and record['status']==2 and record['camp1_team_id'] in ids and record['camp2_team_id'] in ids and max(record['camp1_score'] or 0,record['camp2_score'] or 0)>0:
        score=[record['camp1_score'] if tid==record['camp1_team_id'] else record['camp2_score'] for tid in ids]
        complete=all(x is not None for x in score)
    else:
        try:bo=int(first['bo'])
        except (ValueError,TypeError):bo=0
        complete=bool(bo and known==len(games) and max(score)>bo/2)
    return dict(team_ids=ids,score=score,complete=complete,
                winner=ids[score.index(max(score))] if complete and score[0]!=score[1] else None)


def duration_scope(q,where,args):
    clauses=[]
    for key,op in (('duration_min','>='),('duration_max','<=')):
        raw=(q.get(key) or [''])[0].strip()
        if not raw:continue
        try:
            if ':' in raw:
                minutes,seconds=raw.split(':')
                if not minutes.isdigit() or not seconds.isdigit() or not 0<=int(seconds)<60:continue
                value=int(minutes)*60+int(seconds)
            else:value=float(raw)*60
            if not math.isfinite(value) or value<0:continue
        except (ValueError,TypeError):continue
        clauses.append(f'g.duration_sec {op} ?');args=[*args,value]
    if clauses:
        where+=' AND g.duration_sec>0 AND '+((' OR '.join(x.replace('>=','<').replace('<=','>') for x in clauses)) if (q.get('exclude_duration') or [''])[0]=='1' else ' AND '.join(clauses))
    return where,args


def bo_scope(q,where,args):
    values=list(dict.fromkeys(x for x in (q.get('bo') or [''])[0].split(',') if x in ('1','3','5','7','9')))
    if values:
        op='NOT IN' if (q.get('exclude_bo') or [''])[0]=='1' else 'IN'
        where+=' AND CAST(g.bo AS INTEGER) '+op+' ('+','.join('?' for _ in values)+')'
        args=[*args,*map(int,values)]
    return where,args


def api_options(con,q,Filters,team_ids,canonical_team):
    """Faceted candidates: ignore this dimension's selections, keep all other constraints."""
    one=lambda k,d='':(q.get(k) or [d])[0]
    kind=one('kind','team')
    if kind not in ('team','player','hero','position','league'):
        return dict(options=[])
    index=1 if one('side','0')=='1' else 0
    sides=[read_side(one('left','{}')),read_side(one('right','{"enabled":false}'))]
    if kind!='league':
        sides[index]['enabled']=True
        sides[index][kind]=[]
    lineage={tid:team_ids(tid) for s in sides for tid in (*s['team'],*s['excludeIds']['team'])}
    team_ids=lambda tid:lineage.get(tid,[tid])
    shared={k:q[k] for k in ('league','exclude_league_ids','year_from','year_to','exclude_year') if k in q and (kind!='league' or k not in ('league','exclude_league_ids'))}
    where,args=Filters(shared).where()
    where,args=duration_scope(q,where,args)
    where,args=bo_scope(q,where,args)
    for side in sides:
        if not side['enabled']:continue
        sq={k:[','.join(side[k])] for k in ('team','player','hero','position') if side[k]}
        sq['bp']=['any' if side['exclude']['bp'] else side['bp']]
        extra,values=Filters(sq).where(include_players=False)
        if side['player']:
            extra+=' AND g.game_id IN (SELECT game_id FROM game_players WHERE player_key IN ('+','.join('?' for _ in side['player'])+'))'
            values+=side['player']
        where+=' AND ('+extra+')';args+=values
    games=[dict(r) for r in con.execute('SELECT g.* FROM games_all g WHERE '+where,args)]
    ps=defaultdict(list);hs=defaultdict(list)
    if games:
        if kind in ('player','position') or any(s['enabled'] and (s['player'] or s['position']) for s in sides):
            for r in con.execute('SELECT p.game_id,p.player_key,p.camp,p.hero_id,p.position_desc FROM game_players p JOIN games_all g USING(game_id) WHERE '+where,args):ps[r['game_id']].append(dict(r))
        if kind=='hero' or any(s['enabled'] and s['hero'] for s in sides):
            for r in con.execute('SELECT h.game_id,h.hero_id,h.camp,h.is_ban FROM game_heroes h JOIN games_all g USING(game_id) WHERE '+where,args):hs[r['game_id']].append(dict(r))
    counts=defaultdict(set);names=defaultdict(set);canonical={}
    for g in games:
        gid=g['game_id'];camps=matched_camps(sides,g,ps[gid],hs[gid],team_ids)
        if not any(camps):continue
        if kind=='league':
            counts[g['league_id']].add(gid)
            if (g['league_id'].startswith('L:King Pro League/') or '年度总决赛' in g['league_name']
                or ('KPL' in g['league_name'] and '杯' not in g['league_name'] and '选拔' not in g['league_name'])):
                counts['__kpl__'].add(gid)
            continue
        side=sides[index];own=camps[index]
        if not own:continue
        if kind=='team':
            for camp in own:
                tid=g[f'team{camp}_id']
                if not tid:continue
                if tid not in canonical:canonical[tid]=canonical_team(tid)
                ident=canonical[tid];counts[ident].add(gid);names[ident].add(g[f'team{camp}_name'])
        elif kind in ('player','position'):
            candidates=selected_players(side,ps[gid],own)
            if side['bp']=='any' and side['hero']:
                banned_camps={h['camp'] for h in hs[gid] if h['is_ban'] and (not side['hero'] or str(h['hero_id']) in side['hero']) and str(h['hero_id']) not in side['excludeIds']['hero']}
                candidates += [p for p in ps[gid] if p['camp'] in own & banned_camps
                               and (not side['player'] or p['player_key'] in side['player'])
                               and (not side['position'] or p['position_desc'] in side['position'])]
            for p in candidates:
                ident=p['player_key'] if kind=='player' else p['position_desc']
                if ident:counts[ident].add(gid)
        else:
            allowed=selected_players(side,ps[gid],own)
            for h in hs[gid]:
                if h['camp'] not in own:continue
                if side['bp']!='any' and bool(h['is_ban'])!=(side['bp']=='ban'):continue
                if not h['is_ban'] and (side['player'] or side['position']) and not any(p['camp']==h['camp'] and p['hero_id']==h['hero_id'] for p in allowed):continue
                counts[str(h['hero_id'])].add(gid)
    return dict(options=[dict(id=str(key),games=len(value),names=sorted(n for n in names[key] if n))
                         for key,value in sorted(counts.items(),key=lambda x:(-len(x[1]),str(x[0])))])


def api_query(con,q,Filters,team_ids,hero_maps):
    one=lambda k,d='':(q.get(k) or [d])[0]
    sides=[read_side(one('left','{}')),read_side(one('right','{"enabled":false}'))]
    lineage={tid:team_ids(tid) for side in sides for tid in (*side['team'],*side['excludeIds']['team'])}
    team_ids=lambda tid:lineage.get(tid,[tid])
    view=one('view','game');view=view if view in ('game','player','hero') else 'game'
    cache_key=_query_cache_key(q);now=time.monotonic()
    cached_core=_query_core_cache.get(cache_key)
    if cached_core and now-cached_core[0]<60:
        _,cached_view,cached_rows,total,stats,matched_games=cached_core
        return _finish_query(con,q,cached_view,list(cached_rows),total,stats,matched_games,hero_maps)
    if cached_core:_query_core_cache.pop(cache_key,None)
    base=Filters({k:q[k] for k in ('league','exclude_league_ids','year_from','year_to','exclude_year') if k in q})
    where,args=base.where()
    where,args=duration_scope(q,where,args)
    where,args=bo_scope(q,where,args)
    games=[dict(r) for r in con.execute('SELECT g.* FROM games_all g WHERE '+where+' ORDER BY g.date DESC,g.game_id',args)]
    by_id={g['game_id']:g for g in games}
    candidate_where,candidate_args=where,list(args)
    for side in sides:
        if not side['enabled']:continue
        sq={k:[','.join(side[k])] for k in ('team','player','hero','position') if side[k]}
        sq['bp']=['any' if side['exclude']['bp'] else side['bp']]
        extra,values=Filters(sq).where(include_players=False)
        if side['player']:
            extra+=' AND g.game_id IN (SELECT game_id FROM game_players WHERE player_key IN ('+','.join('?' for _ in side['player'])+'))'
            values+=side['player']
        candidate_where+=' AND ('+extra+')';candidate_args+=values
    candidate_ids={r[0] for r in con.execute('SELECT g.game_id FROM games_all g WHERE '+candidate_where,candidate_args)}
    players=defaultdict(list);heroes=defaultdict(list);series=defaultdict(list)
    if games:
        if view!='game' or any(s['enabled'] and (s['player'] or s['position'] or s['excludeIds']['player']) for s in sides):
            for r in con.execute('SELECT p.* FROM game_players p JOIN games_all g ON g.game_id=p.game_id WHERE '+candidate_where,candidate_args):
                players[r['game_id']].append(dict(r))
        if view=='hero' or any(s['enabled'] and (s['hero'] or s['excludeIds']['hero']) for s in sides):
            for r in con.execute('SELECT h.game_id,h.hero_id,h.camp,h.is_ban FROM game_heroes h JOIN games_all g ON g.game_id=h.game_id WHERE '+candidate_where,candidate_args):
                heroes[r['game_id']].append(dict(r))
    for g in games:series[g['match_key'] or g['game_id']].append(g)
    official={str(r['match_id']):dict(r) for r in con.execute('SELECT * FROM matches')}
    scores={key:series_score(gs,official) for key,gs in series.items()}
    chosen={}
    for g in games:
        if g['game_id'] not in candidate_ids:continue
        camps=matched_camps(sides,g,players[g['game_id']],heroes[g['game_id']],team_ids)
        if any(camps):chosen[g['game_id']]=camps
    stats=[]
    for i,side in enumerate(sides):
        stat=dict(enabled=side['enabled'],games=0,wins=0,known_games=0,ambiguous=0,kda=None,stat_rows=0)
        rows=[];match_teams=defaultdict(set)
        for gid,camps in chosen.items():
            own=camps[i]
            if not own:continue
            g=by_id[gid];stat['games']+=1
            rate_camps=own
            if view=='hero':
                rate_camps={camp for camp in own if any(
                    h['camp']==camp and (not side['hero'] or str(h['hero_id']) in side['hero']) and str(h['hero_id']) not in side['excludeIds']['hero']
                    and (side['bp']=='any' or bool(h['is_ban'])==(side['bp']=='ban'))
                    for h in heroes[gid])}
            if len(own)==1:
                camp=next(iter(own));match_teams[g['match_key'] or gid].add(g[f'team{camp}_id'])
                if camp in rate_camps and g['winner_camp'] in (1,2):
                    stat['known_games']+=1;stat['wins']+=int(g['winner_camp']==camp)
            else:stat['ambiguous']+=1
            if side['bp']!='ban':rows+=selected_players(side,players[gid],own)
        stat['kda'],stat['stat_rows']=kda(rows) if side['bp']!='ban' else (None,0)
        stat.update(matches=len(match_teams),match_wins=0,known_matches=0)
        for mid,tids in match_teams.items():
            score=scores[mid]
            if len(tids)==1 and score['winner']:
                stat['known_matches']+=1;stat['match_wins']+=int(score['winner'] in tids)
        stat['winrate']=round(stat['wins']/stat['known_games']*100,1) if stat['known_games'] else None
        stat['match_winrate']=round(stat['match_wins']/stat['known_matches']*100,1) if stat['known_matches'] else None
        stats.append(stat)
    rows=[]
    if view=='game':
        included={by_id[gid]['match_key'] or gid for gid in chosen}
        chosen_by_match=defaultdict(list)
        for gid in chosen:chosen_by_match[by_id[gid]['match_key'] or gid].append(gid)
        for mid,gs in series.items():
            if mid not in included:continue
            first=gs[0];score=scores[mid]
            row={k:first[k] for k in ('date','league_id','league_name','stage','team1_id','team2_id','team1_name','team2_name','game_id')}
            # Keep the first known perspective on the left, independently of blue/red swaps.
            left_ids={by_id[gid][f'team{next(iter(chosen[gid][0]))}_id'] for gid in chosen_by_match[mid] if len(chosen[gid][0])==1}
            if len(left_ids)==1 and first['team2_id'] in left_ids:
                for suffix in ('id','name'):row['team1_'+suffix],row['team2_'+suffix]=row['team2_'+suffix],row['team1_'+suffix]
                row['score1'],row['score2']=score['score'][1],score['score'][0]
            else:row['score1'],row['score2']=score['score']
            row.update(match_key=mid,complete=score['complete'],recorded_games=len(gs),matched_games=sum(g['game_id'] in chosen for g in gs),
                       total_duration_sec=sum(max(0,int(g.get('duration_sec') or 0)) for g in gs))
            rows.append(row)
    elif view=='player':
        for gid,camps in chosen.items():
            g=by_id[gid]
            for i,own in enumerate(camps):
                if not own or sides[i]['bp']=='ban':continue
                for p in selected_players(sides[i],players[gid],own):
                    row={**g,**p,'side':i}
                    row['won']=p['camp']==g['winner_camp'] if g['winner_camp'] in (1,2) else None
                    rows.append(row)
    else:
        # Hero BP view is a per-game log. Keep picks tied to the player who
        # actually used the hero; bans belong to the team and have no player.
        for gid,camps in chosen.items():
            g=by_id[gid]
            for i,own in enumerate(camps):
                if not own:continue
                side=sides[i]
                for h in heroes[gid]:
                    if h['camp'] not in own or (side['hero'] and str(h['hero_id']) not in side['hero']) or str(h['hero_id']) in side['excludeIds']['hero']:continue
                    if side['bp']!='any' and bool(h['is_ban'])!=(side['bp']=='ban'):continue
                    matching=[] if h['is_ban'] else [p for p in selected_players(side,players[gid],own)
                        if p['camp']==h['camp'] and p['hero_id']==h['hero_id']]
                    if not h['is_ban'] and (side['player'] or side['position']) and not matching:continue
                    # A pick is one player record; bans remain one team-level record.
                    records=matching if matching else [None]
                    for p in records:
                        row={**g,**(p or {}),'side':i,'camp':h['camp'],'hero_id':h['hero_id'],
                             'is_ban':bool(h['is_ban']),'won':(h['camp']==g['winner_camp'] if g['winner_camp'] in (1,2) else None)}
                        rows.append(row)
        rows.sort(key=lambda r:(r.get('date') or '',r.get('game_id') or '',r['side'],r['is_ban']),reverse=True)
    if view!='game':
        # Player stats and hero BP are views of a small game, not lists of
        # individual player/BP records. Fold those records into one row per game.
        grouped={}
        for detail in rows:
            gid=detail['game_id']
            g=by_id[gid]
            if gid not in grouped:
                grouped[gid]={**g,'perspectives':[{'camps':[]} for _ in range(2)],'score1':None,'score2':None,
                              'complete':g.get('winner_camp') in (1,2)}
            target=grouped[gid]['perspectives'][detail['side']]
            camp=detail['camp']
            party=next((x for x in target['camps'] if x['camp']==camp),None)
            if party is None:
                party={'camp':camp,'team_id':g[f'team{camp}_id'],'team_name':g[f'team{camp}_name'],
                       'team_icon':'','players':[],'bp':[]}
                target['camps'].append(party)
            if view=='player':
                party['players'].append({k:detail.get(k) for k in ('player_key','player_name','team_id','hero_id','kill_num','death_num','assist_num','camp')})
            else:
                bp_entry={'hero_id':detail['hero_id'],'is_ban':detail['is_ban'],'camp':camp,'player':None}
                if detail.get('player_key'):
                    bp_entry['player']={k:detail.get(k) for k in ('player_key','player_name','team_id','hero_id','kill_num','death_num','assist_num','camp')}
                    party['players'].append(bp_entry['player'])
                party['bp'].append(bp_entry)
        # A single enabled query means its opponent is the other team in that game.
        active=[i for i,s in enumerate(sides) if s['enabled']]
        selected_keys={key for side in sides if side['enabled'] for key in side['player']}
        for gid,item in grouped.items():
            g=by_id[gid]
            # With no specific player or hero, both teams may qualify. Keep a
            # conventional blue/red row so kills and outcome have a perspective.
            if active and all(not sides[i]['player'] and not sides[i]['hero'] for i in active):
                all_parties=[c for p in item['perspectives'] for c in p['camps']]
                if any(len(p['camps'])>1 for p in item['perspectives']):
                    for i,camp in enumerate((1,2)):
                        party=next((p for p in all_parties if p['camp']==camp),None)
                        item['perspectives'][i]['camps']=[party] if party else []
            if len(active)==1:
                own=item['perspectives'][active[0]]['camps']
                if len(own)==1:
                    camp=3-own[0]['camp']
                    item['perspectives'][1-active[0]]['camps']=[{'camp':camp,'team_id':g[f'team{camp}_id'],
                        'team_name':g[f'team{camp}_name'],'team_icon':'','players':[],'bp':[]}]
            if len(active)==1 and active[0]==1:
                # Put the active query on the left for a one-sided search, even
                # when the user only enabled the right selector.
                item['perspectives'][0],item['perspectives'][1]=item['perspectives'][1],item['perspectives'][0]
            kills={camp:sum(p['kill_num'] for p in players[gid] if p['camp']==camp and p.get('kill_num') is not None)
                   for camp in (1,2)}
            known={camp:sum(1 for p in players[gid] if p['camp']==camp and p.get('kill_num') is not None) for camp in (1,2)}
            parties=[item['perspectives'][i]['camps'] for i in (0,1)]
            camps=[xs[0]['camp'] if len(xs)==1 else None for xs in parties]
            if all(c in (1,2) for c in camps):
                item['score1']=kills[camps[0]] if known[camps[0]] else None
                item['score2']=kills[camps[1]] if known[camps[1]] else None
                item['score_partial']=any(known[c]<5 for c in camps)
                item['won']=g['winner_camp']==camps[0] if g.get('winner_camp') in (1,2) else None
            else:item['won']=None
            selected_for_sort=[p for perspective in item['perspectives'] for party in perspective['camps']
                               for p in party['players'] if p.get('player_key') in selected_keys]
            item['sort_values']=small_game_sort_values(g,players[gid],selected_for_sort)
            for perspective in item['perspectives']:
                for party in perspective['camps']:
                    party['team_icon']=''
            # Roster details are opt-in; team-only queries remain small-game rows.
            for i,perspective in enumerate(item['perspectives']):
                side=sides[active[0]] if len(active)==1 and i==0 else sides[i] if len(active)>1 else None
                if not side or not side['enabled'] or not (side['player'] or side['hero']):
                    for party in perspective['camps']:
                        party['players']=[]
                        party['bp']=[]
            if view=='hero':
                item['picks']=sum(not h['is_ban'] for p in item['perspectives'] for c in p['camps'] for h in c['bp'])
                item['bans']=sum(h['is_ban'] for p in item['perspectives'] for c in p['camps'] for h in c['bp'])
            grouped[gid]=item
        rows=list(grouped.values())
    total=len(rows);matched_games=len(chosen)
    # Cache immutable, unpaged game rows; every sort toggle and page change can
    # then skip the expensive match/stat aggregation above.
    _query_core_cache[cache_key]=(time.monotonic(),view,copy.deepcopy(rows),total,copy.deepcopy(stats),matched_games)
    if len(_query_core_cache)>4:
        oldest=min(_query_core_cache,key=lambda k:_query_core_cache[k][0])
        _query_core_cache.pop(oldest,None)
    return _finish_query(con,q,view,rows,total,stats,matched_games,hero_maps)
