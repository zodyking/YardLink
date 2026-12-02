import math, re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from urllib.parse import urlencode

UTC=timezone.utc
NY=ZoneInfo('America/New_York')
def now(): return datetime.now(UTC)
def timestamp(value):
    if isinstance(value,(int,float)): return datetime.fromtimestamp(value,UTC)
    d=datetime.fromisoformat(str(value).replace('Z','+00:00'))
    return d.replace(tzinfo=NY).astimezone(UTC) if d.tzinfo is None else d.astimezone(UTC)
def number(v):
    try:
        if isinstance(v,bool): return None
        n=float(v)
        return n if math.isfinite(n) else None
    except (ValueError,TypeError,OverflowError): return None

def points(s):
    result=[]
    for pair in str(s or '')[:50000].split()[:2000]:
        try:
            a,b=map(float,pair.split(','))
            if -90<=a<=90 and -180<=b<=180: result.append([a,b])
        except ValueError: continue
    return result

def sensor(row):
    t=timestamp(row['data_as_of']); speed=number(row.get('speed')); seconds=number(row.get('travel_time'))
    status=str(row.get('status',''))
    return {'id':str(row.get('link_id') or row['id']), 'name':str(row.get('link_name') or '')[:250], 'speed_mph':speed, 'travel_time_seconds':seconds,'observed_at':t.isoformat(),'geometry':points(row.get('link_points')), 'valid':status=='0' and seconds is not None and 0<seconds<=86400 and speed is not None and 0<speed<=120, 'status':status}

def latest_sensors(rows):
    out={}
    for row in rows:
        try:
            s=sensor(row)
            if s['id'] not in out or timestamp(s['observed_at'])>timestamp(out[s['id']]['observed_at']) or (s['observed_at']==out[s['id']]['observed_at'] and not s['valid']): out[s['id']]=s
        except (ValueError,TypeError,KeyError,OverflowError,AttributeError,OSError): continue
    return out

def aggregate(ids, sensors, baseline=None, max_age=900, at=None):
    at=at or now(); valid=[]; missing=[]
    for i in ids:
        s=sensors.get(i)
        if s and s['valid'] and -30 <= (at-timestamp(s['observed_at'])).total_seconds() <= max_age: valid.append(s)
        else: missing.append(i)
    if not ids:
        return {'source':'nyc_dot','status':'not_configured','travel_time_seconds':None,'baseline_seconds':baseline,'delay_seconds':None,'average_speed_mph':None,'coverage':None,'missing_link_ids':[],'observed_at':None,'segments':[],'route_verified':False,'sensor_coverage_complete':False}
    complete=not missing
    seconds=sum(s['travel_time_seconds'] for s in valid) if complete else None
    distance=sum(s['speed_mph']*s['travel_time_seconds']/3600 for s in valid) if complete else None
    return {'source':'nyc_dot','status':'complete' if complete else 'partial' if valid else 'unavailable','travel_time_seconds':round(seconds) if seconds is not None else None,'baseline_seconds':baseline,'delay_seconds':round(seconds-baseline) if seconds is not None and baseline else None,'average_speed_mph':round(distance*3600/seconds,1) if seconds else None,'coverage':round(len(valid)/len(ids),3),'missing_link_ids':missing,'observed_at':min((s['observed_at'] for s in valid),default=None),'segments':valid,'route_verified':False, 'sensor_coverage_complete':complete}

def route_url(c, direction):
    pts=c['points'] if direction=='forward' else c['points'][::-1]
    fmt=lambda p: f'{p[0]},{p[1]}'
    q={'api':1,'origin':fmt(pts[0]),'destination':fmt(pts[-1]),'travelmode':'driving'}
    if len(pts)>2: q['waypoints']='|'.join(map(fmt,pts[1:-1]))
    return 'https://www.google.com/maps/dir/?'+urlencode(q)

DURATION=re.compile(r'(?<![\d.])(?:(\d+)\s*(?:h(?:ours?|rs?)?)\s*)?(?:(\d+)\s*(?:m(?:in(?:ute)?s?)?))(?=\b)|(?<![\d.])(\d+)\s*(?:h(?:ours?|rs?)?)\b',re.I)
DISTANCE=re.compile(r'([\d,.]+)\s*(mi|km)\b',re.I)
def parse_card(text):
    if not isinstance(text,str) or len(text)>5000: return None
    durations=[]
    for m in DURATION.finditer(text):
        h,mins,honly=m.groups(); durations.append(3600*int(h or honly or 0)+60*int(mins or 0))
    if not durations or not durations[0]: return None
    d=DISTANCE.search(text)
    try: distance=float(d[1].replace(',',''))*(1 if d[2].lower()=='mi' else .621371) if d else None
    except ValueError: return None
    if distance is None or not 0<distance<=1000 or not 0<durations[0]<=86400 or distance*3600/durations[0]>120: return None
    return {'travel_time_seconds':durations[0],'distance_miles':round(distance,2),'route_text':text[:500]}

def choose_card(cards, required):
    candidates=[]
    for text in cards:
        p=parse_card(text)
        if p and (not required or re.search(r'(?<![\w])'+re.escape(required)+r'(?![\w])',text,re.I)): candidates.append(p)
    if not candidates: raise ValueError('No visible route card matched the configured road name and duration/distance.')
    if len(candidates)>1: raise ValueError('Multiple matching route cards; corridor ambiguous')
    return candidates[0]

def distance_to_line(p, line):
    scale=math.cos(math.radians(p[0])); best=float('inf')
    for a,b in zip(line,line[1:]):
        ax,ay=(a[1]-p[1])*scale,a[0]-p[0]; bx,by=(b[1]-p[1])*scale,b[0]-p[0]
        dx,dy=bx-ax,by-ay; den=dx*dx+dy*dy
        t=max(0,min(1,-(ax*dx+ay*dy)/den)) if den else 0
        best=min(best,math.hypot(ax+t*dx,ay+t*dy)*111195)
    return best

def match_events(events,c,direction):
    result=[]; expected=c[direction].get('incident_direction','').casefold(); road=c.get('incident_road','').casefold()
    line=c['points']; radius=c.get('incident_radius_m',300)
    latpad=radius/110000; lonpad=radius/(110000*max(.001,min(abs(math.cos(math.radians(p[0]))) for p in line)))
    minlat=min(p[0] for p in line)-latpad; maxlat=max(p[0] for p in line)+latpad
    minlon=min(p[1] for p in line)-lonpad; maxlon=max(p[1] for p in line)+lonpad
    seen=set()
    for e in events:
        if not isinstance(e,dict): continue
        lat,lon=number(e.get('Latitude')),number(e.get('Longitude'))
        if lat is None or lon is None or not (-90<=lat<=90 and -180<=lon<=180): continue
        if not (minlat<=lat<=maxlat and minlon<=lon<=maxlon): continue
        dist=distance_to_line([lat,lon],line)
        if dist>c.get('incident_radius_m',300): continue
        actual=str(e.get('DirectionOfTravel') or '').strip().casefold()
        broad={'','none','all directions','both directions','unknown'}
        if expected and actual not in broad and actual!=expected: continue
        roadway=str(e.get('RoadwayName') or '')
        if road and roadway and not re.search(r'(?<![\w])'+re.escape(road)+r'(?![\w])',roadway,re.I): continue
        eid=str(e.get('ID',e.get('Id','')))[:100]
        if eid and eid in seen: continue
        if eid: seen.add(eid)
        result.append({'id':eid,'type':str(e.get('EventType') or 'Unknown')[:100],'description':str(e.get('Description') or '')[:1000],'road':roadway[:200],'direction':actual[:40],'latitude':lat,'longitude':lon,'match':'possible' if not expected or actual in broad or not road or not roadway else 'road_and_direction_match','distance_from_corridor_m':round(dist),'bridge_level_verified':False,'last_updated':str(e.get('LastUpdated') or '')[:100]})
    return sorted(result,key=lambda e:e['distance_from_corridor_m'])
