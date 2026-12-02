"""API-only, single-process corridor service."""
import asyncio
import copy
import json
import logging
import os
import sqlite3
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from .core import now, timestamp, aggregate, route_url, match_events
from .providers import fetch_nyc, fetch_events, google_browser
from .security import SecretUnavailable, authorized, read_secret, service_token

log = logging.getLogger('yardlink')
DB = Path(os.getenv('YLTE_DATA', './data')) / 'traffic.sqlite3'
MAX_CORRIDORS = 100
MAX_GOOGLE = 4
MAX_BODY = 65536
MAX_HISTORY = 200
MANUAL_COOLDOWN = 30

class Model(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False, str_strip_whitespace=True)

LinkID = Annotated[str, Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_.:-]+$')]
class Direction(Model):
    label: str = Field(min_length=1, max_length=80)
    link_ids: list[LinkID] = Field(default_factory=list, max_length=100)
    baseline_seconds: int | None = Field(default=None, gt=0, le=86400)
    google_road: str = Field(default='', max_length=120)
    expected_distance_miles: float | None = Field(default=None, gt=0, le=1000)
    incident_direction: Literal['','Northbound','Eastbound','Southbound','Westbound','Inbound','Outbound'] = ''
    @field_validator('link_ids')
    @classmethod
    def unique(cls, v):
        if len(v) != len(set(v)): raise ValueError('Duplicate link IDs')
        return v

class Corridor(Model):
    name: str = Field(min_length=1, max_length=120)
    points: list[tuple[float,float]] = Field(min_length=2, max_length=200)
    forward: Direction
    reverse: Direction
    provider: Literal['nyc_dot','google_browser','demo'] = 'nyc_dot'
    incident_road: str = Field(default='', max_length=100)
    incident_radius_m: int = Field(default=300, ge=20, le=2000)
    @field_validator('points')
    @classmethod
    def coords(cls, v):
        if any(not(-90 <= a <= 90 and -180 <= b <= 180) for a,b in v): raise ValueError('Coordinates must be [latitude, longitude]')
        if len(set(v)) != len(v): raise ValueError('Coordinates must be distinct')
        return v
    @model_validator(mode='after')
    def distinct(self):
        if set(self.forward.link_ids) & set(self.reverse.link_ids): raise ValueError('Directions cannot share sensor IDs')
        if self.provider == 'google_browser':
            if len(self.points)>11: raise ValueError('Google mode supports up to nine waypoints')
            if any(not d.google_road or not d.expected_distance_miles for d in (self.forward,self.reverse)):
                raise ValueError('Google mode requires a road name and expected distance in both directions')
        # One-way corridors are allowed: a direction with no sensors reports
        # 'not_configured'. At least one direction must have sensors.
        if self.provider == 'nyc_dot' and not (self.forward.link_ids or self.reverse.link_ids):
            raise ValueError('NYC DOT requires link IDs for at least one direction')
        return self

class Settings(Model):
    interval_seconds: int = Field(default=300, ge=60, le=86400)
    max_age_seconds: int = Field(default=900, ge=60, le=86400)
    history_days: int = Field(default=30, ge=1, le=365)
    google_enabled: bool = False
    google_auto: bool = False
    google_store: bool = False
    @model_validator(mode='after')
    def validate_settings(self):
        if (self.google_auto or self.google_store) and not self.google_enabled: raise ValueError('Enable Google collector first')
        if self.google_auto and self.interval_seconds<300: raise ValueError('Google automatic collection requires at least 300 seconds')
        if self.max_age_seconds < self.interval_seconds: raise ValueError('max_age_seconds must be at least interval_seconds')
        return self

@contextmanager
def connect():
    c=sqlite3.connect(DB,timeout=5); c.row_factory=sqlite3.Row
    try:
        c.execute('PRAGMA foreign_keys=ON')
        with c: yield c
    finally: c.close()

def init():
    DB.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    with connect() as c:
        c.executescript('''PRAGMA journal_mode=WAL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS corridors (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, corridor_id INTEGER, at TEXT, body TEXT);
        CREATE INDEX IF NOT EXISTS snapshots_idx ON snapshots(corridor_id,id);
        CREATE INDEX IF NOT EXISTS snapshots_at ON snapshots(at);''')
        old=c.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
        if old:
            config=json.loads(old[0]); config.pop('event_key',None)
            if 'history_days' not in config:
                config.update(google_enabled=False,google_auto=False,google_store=False)
            config['max_age_seconds']=max(config.get('max_age_seconds',900),config.get('interval_seconds',300))
            c.execute("UPDATE kv SET value=? WHERE key='settings'",(Settings.model_validate(config).model_dump_json(),))
        c.execute("INSERT OR IGNORE INTO kv VALUES('initialized','true')")
        # Explicit demo opt-in, never synthesize a production corridor.
        if os.getenv('YLTE_DEMO')=='1' and not c.execute('SELECT 1 FROM corridors').fetchone():
            demo=Corridor(name='George Washington Bridge (demo)',points=[(40.851,-73.968),(40.850,-73.953)],forward=Direction(label='New York bound',baseline_seconds=480,incident_direction='Eastbound'),reverse=Direction(label='New Jersey bound',baseline_seconds=480,incident_direction='Westbound'),provider='demo')
            c.execute('INSERT INTO corridors(body) VALUES(?)',(demo.model_dump_json(),))
    DB.chmod(0o600)

def get_settings():
    with connect() as c: r=c.execute("SELECT value FROM kv WHERE key='settings'").fetchone()
    return Settings.model_validate_json(r[0]) if r else Settings()

def get_corridors():
    with connect() as c: return [{'id':r['id'],**json.loads(r['body'])} for r in c.execute('SELECT * FROM corridors ORDER BY id')]

def lookup(i):
    with connect() as c: row=c.execute('SELECT body FROM corridors WHERE id=?',(i,)).fetchone()
    if not row: raise HTTPException(404,'Corridor not found')
    return {'id':i,**json.loads(row[0])}

def store_snapshot(i,s):
    # Compact history; no duplicate geometry, raw cards or secrets.
    data=copy.deepcopy(s)
    for k in ('forward','reverse'):
        data[k].pop('segments',None)
        # Store incident counts, not duplicate long descriptions on every poll.
        data[k].pop('incidents',None)
    with connect() as c:
        c.execute('INSERT INTO snapshots(corridor_id,at,body) VALUES(?,?,?)',(i,s['checked_at'],json.dumps(data,allow_nan=False)))
        c.execute('DELETE FROM snapshots WHERE corridor_id=? AND id NOT IN (SELECT id FROM snapshots WHERE corridor_id=? ORDER BY id DESC LIMIT 10000)',(i,i))

def prune(days):
    from datetime import timedelta
    with connect() as c: c.execute('DELETE FROM snapshots WHERE at < ?',((now()-timedelta(days=days)).isoformat(),))

state={}
lock=asyncio.Lock()

def error_reading(source,reason,label=None):
    return {'label':label,'source':source,'status':'unavailable','travel_time_seconds':None,'delay_seconds':None,'average_speed_mph':None,'observed_at':None,'coverage':None,'segments':[],'error':reason,'route_verified':False,'incidents':[],'incident_status':'unavailable','incident_count':None}

def health_record(status,**kw): return {'status':status,'checked_at':now().isoformat(),**kw}

async def poll(only=None,manual=False):
    if lock.locked():
        if manual: raise HTTPException(409,'Refresh or configuration change already in progress',headers={'Retry-After':'30'})
        return None
    async with lock:
        if manual:
            remaining=MANUAL_COOLDOWN-(time.monotonic()-state.get('last_manual',-1e9))
            if remaining>0: raise HTTPException(429,'Refresh cooldown',headers={'Retry-After':str(int(remaining)+1)})
            state['last_manual']=time.monotonic()
        config=get_settings(); corridors=[c for c in get_corridors() if only is None or c['id']==only]
        state['polling']=True
        try:
            return await collect(corridors,config,manual)
        finally: state['polling']=False

async def collect(corridors,config,manual):
    # Feeds run concurrently, bounded by their own wall-clock timeouts.
    key_error=False
    try: key=read_secret('YLTE_511NY_KEY')
    except SecretUnavailable: key,key_error='',True
    async def no_events(): return []
    sensors,events=await asyncio.gather(fetch_nyc(),fetch_events(key) if key else no_events(),return_exceptions=True)
    if isinstance(sensors,Exception):
        sensors={}; state['providers']['nyc_dot']=health_record('error',error='Feed unavailable')
    else: state['providers']['nyc_dot']=health_record('ok',count=len(sensors))
    state['sensors']=sensors
    event_status='error' if key_error else 'not_configured' if not key else 'error' if isinstance(events,Exception) else 'ok'
    if isinstance(events,Exception): events=[]
    state['providers']['511ny']=health_record(event_status,**({'error':'Key file could not be read'} if key_error else {}))
    for c in corridors:
        i=c['id']; provider=c['provider']
        if provider=='demo' and os.getenv('YLTE_DEMO')!='1':
            continue
        if provider=='google_browser' and any(not c[d].get('google_road') or not c[d].get('expected_distance_miles') for d in ('forward','reverse')):
            reason='Update corridor with expected distance and road name for both directions'
            state['latest'][i]={'corridor_id':i,'checked_at':now().isoformat(),'demo':False,'forward':error_reading(provider,reason,c['forward']['label']),'reverse':error_reading(provider,reason,c['reverse']['label'])}
            continue
        if provider=='google_browser' and (not config.google_enabled or not state['google_authorized'] or (not manual and not config.google_auto)):
            if i in state['latest'] and config.google_enabled and state['google_authorized']: continue
            reason='Browser collector disabled, authorization not configured, or manual refresh required'
            state['latest'][i]={'corridor_id':i,'checked_at':now().isoformat(),'demo':False,'forward':error_reading(provider,reason,c['forward']['label']),'reverse':error_reading(provider,reason,c['reverse']['label'])}
            continue
        snapshot={'corridor_id':i,'checked_at':now().isoformat(),'demo':provider=='demo'}
        for direction in ('forward','reverse'):
            d=c[direction]
            if provider=='demo':
                seconds=1440 if direction=='forward' else 540; baseline=d['baseline_seconds'] or 480
                reading={'source':'demo','status':'simulated','travel_time_seconds':seconds,'baseline_seconds':baseline,'delay_seconds':seconds-baseline,'average_speed_mph':8 if direction=='forward' else 22,'coverage':1,'observed_at':now().isoformat(),'segments':[],'route_verified':False}
            elif provider=='nyc_dot': reading=aggregate(d['link_ids'],sensors,d['baseline_seconds'],config.max_age_seconds)
            else:
                try: reading=await google_browser(c,direction)
                except Exception: reading=error_reading(provider,'Browser route unavailable or ambiguous',d['label'])
            reading['incidents']=([{'id':'demo-1','type':'Accident','description':'Simulated right lane blocked','match':'demo'}] if direction=='forward' else []) if provider=='demo' else match_events(events,c,direction)
            reading['incident_count']=len(reading['incidents']) if event_status=='ok' or provider=='demo' else None
            reading['incidents_truncated']=len(reading['incidents'])>50
            reading['incidents']=reading['incidents'][:50]
            reading['incident_status']='simulated' if provider=='demo' else event_status
            reading['incidents_checked_at']=now().isoformat() if provider=='demo' else state['providers']['511ny']['checked_at']
            reading['label']=d['label']
            snapshot[direction]=reading
        snapshot['checked_at']=now().isoformat()
        state['latest'][i]=snapshot
        if provider!='google_browser' or config.google_store: store_snapshot(i,snapshot)
    prune(config.history_days)
    state['last_poll']=now().isoformat()
    state['last_poll_error']=None
    return {'checked_at':state['last_poll'],'providers':state['providers'],'corridors':len(corridors)}

async def worker():
    while True:
        try: await poll()
        except Exception:
            log.error('Poll failed; will retry on next interval')
            state['last_poll_error']=now().isoformat()
        await asyncio.sleep(get_settings().interval_seconds)

@asynccontextmanager
async def lifespan(app):
    global lock
    init(); prune(get_settings().history_days); lock=asyncio.Lock()
    state.clear(); state.update(sensors={},latest={},providers={},last_poll=None,polling=False,last_manual=-1e9,token=service_token(DB.parent),google_authorized=os.getenv('YLTE_GOOGLE_AUTHORIZED')=='1')
    task=asyncio.create_task(worker()) if os.getenv('YLTE_DISABLE_WORKER')!='1' else None
    try: yield
    finally:
        if task:
            task.cancel()
            try: await task
            except asyncio.CancelledError: pass

app=FastAPI(title='Yard Link Traffic Engine',version='0.2.1',lifespan=lifespan,docs_url=None,redoc_url=None)

class Guard:
    """Auth and bounded body before FastAPI parses input, including chunked bodies."""
    def __init__(self,app): self.app=app
    async def __call__(self,scope,receive,send):
        if scope['type']!='http':
            await self.app(scope,receive,send); return
        headers=dict(scope['headers']); public=scope['method']=='GET' and scope['path'] in ('/','/healthz')
        async def safe_send(message):
            if message['type']=='http.response.start':
                message['headers']=[*message.get('headers',[]),(b'cache-control',b'no-store'),(b'x-content-type-options',b'nosniff')]
            await send(message)
        if not public and not authorized(headers.get(b'authorization',b'').decode('latin-1'),state.get('token')):
            await JSONResponse({'detail':'Unauthorized'},401,headers={'WWW-Authenticate':'Bearer'})(scope,receive,safe_send); return
        if scope['method'] in ('POST','PUT','PATCH','DELETE'):
            body=bytearray()
            try:
                async with asyncio.timeout(10):
                    while True:
                        msg=await receive()
                        if msg['type']=='http.disconnect': return
                        body.extend(msg.get('body',b''))
                        if len(body)>MAX_BODY:
                            await JSONResponse({'detail':'Request too large'},413)(scope,receive,safe_send); return
                        if not msg.get('more_body'): break
            except TimeoutError:
                await JSONResponse({'detail':'Request timeout'},408)(scope,receive,safe_send); return
            sent=False
            async def replay():
                nonlocal sent
                if not sent:
                    sent=True; return {'type':'http.request','body':bytes(body),'more_body':False}
                return await receive()
            await self.app(scope,replay,safe_send)
        else: await self.app(scope,receive,safe_send)

app.add_middleware(Guard)

@app.get('/')
async def home(): return {'service':'Yard Link Traffic Engine','version':'0.2.1','api':'/openapi.json','health':'/healthz'}
@app.get('/healthz')
async def healthz(): return {'status':'ok'}
@app.get('/api/health')
async def health(): return {'status':'polling' if state['polling'] else 'degraded' if state.get('last_poll_error') or any(p['status']=='error' for p in state['providers'].values()) else 'ready' if state['last_poll'] else 'starting','last_poll':state['last_poll'],'last_poll_error':state.get('last_poll_error'),'providers':state['providers']}
@app.get('/api/settings')
async def settings():
    try: configured=bool(read_secret('YLTE_511NY_KEY'))
    except SecretUnavailable: configured=False
    return {**get_settings().model_dump(),'event_key_configured':configured,'google_authorized':state['google_authorized']}
@app.put('/api/settings')
async def update_settings(s:Settings):
    if s.google_enabled and not state['google_authorized']: raise HTTPException(403,'Google collector requires operator authorization at deployment')
    if lock.locked(): raise HTTPException(409,'Refresh in progress')
    async with lock:
        with connect() as c: c.execute("INSERT INTO kv VALUES('settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",(s.model_dump_json(),))
        if not s.google_enabled:
            for c in get_corridors():
                if c['provider']=='google_browser': state['latest'].pop(c['id'],None)
        prune(s.history_days)
    return await settings()
@app.get('/api/corridors')
async def corridors(): return get_corridors()

def check_capacity(c,exclude=None):
    others=[x for x in get_corridors() if x['id']!=exclude]
    if len(others)>=MAX_CORRIDORS: raise HTTPException(409,'Corridor limit reached')
    if c.provider=='google_browser' and sum(x['provider']=='google_browser' for x in others)>=MAX_GOOGLE: raise HTTPException(409,'Browser corridor limit reached')
    if c.provider=='demo' and os.getenv('YLTE_DEMO')!='1': raise HTTPException(403,'Demo mode is disabled')

@app.post('/api/corridors',status_code=201)
async def create(c:Corridor):
    if lock.locked(): raise HTTPException(409,'Refresh in progress')
    async with lock:
        check_capacity(c)
        with connect() as db: i=db.execute('INSERT INTO corridors(body) VALUES(?)',(c.model_dump_json(),)).lastrowid
    return lookup(i)
@app.put('/api/corridors/{i}')
async def update(i:int,c:Corridor):
    if lock.locked(): raise HTTPException(409,'Refresh in progress')
    async with lock:
        lookup(i); check_capacity(c,i)
        with connect() as db:
            db.execute('UPDATE corridors SET body=? WHERE id=?',(c.model_dump_json(),i)); db.execute('DELETE FROM snapshots WHERE corridor_id=?',(i,))
        state['latest'].pop(i,None)
    return lookup(i)
@app.delete('/api/corridors/{i}')
async def delete(i:int):
    if lock.locked(): raise HTTPException(409,'Refresh in progress')
    async with lock:
        lookup(i)
        with connect() as db:
            db.execute('DELETE FROM corridors WHERE id=?',(i,)); db.execute('DELETE FROM snapshots WHERE corridor_id=?',(i,))
        state['latest'].pop(i,None)
    return {'deleted':True}

def age(t): return max(0,int((now()-timestamp(t)).total_seconds())) if t else None

def live(i):
    c=lookup(i); s=state['latest'].get(i)
    if not s: return {'corridor_id':i,'checked_at':None,'demo':c['provider']=='demo','forward':error_reading(c['provider'],'Not refreshed yet',c['forward']['label']),'reverse':error_reading(c['provider'],'Not refreshed yet',c['reverse']['label'])}
    s=copy.deepcopy(s); max_age=get_settings().max_age_seconds
    for k in ('forward','reverse'):
        r=s[k]; r['age_seconds']=age(r.get('observed_at'))
        if r['age_seconds'] is not None and r['age_seconds']>max_age:
            r.update(status='stale',travel_time_seconds=None,delay_seconds=None,average_speed_mph=None,segments=[],route_verified=False,sensor_coverage_complete=False)
        incident_age=age(r.get('incidents_checked_at'))
        if incident_age is not None and incident_age>max_age:
            r.update(incident_status='stale',incidents=[],incident_count=None,incidents_truncated=False)
    return s
@app.get('/api/corridors/live')
async def all_live(): return [live(c['id']) for c in get_corridors()]
@app.get('/api/corridors/{i}/live')
async def live_endpoint(i:int): return live(i)
@app.get('/api/corridors/{i}/history')
async def history(i:int,limit:int=Query(100,ge=1,le=MAX_HISTORY)):
    lookup(i)
    with connect() as c: rows=[json.loads(r[0]) for r in c.execute('SELECT body FROM snapshots WHERE corridor_id=? ORDER BY id DESC LIMIT ?',(i,limit))][::-1]
    for row in rows:
        for direction in ('forward','reverse'):
            if isinstance(row.get(direction),dict): row[direction]['route_verified']=False
    return rows
@app.post('/api/refresh')
async def refresh(): return await poll(manual=True)
@app.post('/api/corridors/{i}/refresh')
async def refresh_one(i:int): lookup(i); await poll(i,manual=True); return live(i)
@app.get('/api/sensors')
async def sensor_catalog(q:str=Query('',max_length=100)):
    max_age=get_settings().max_age_seconds; out=[]
    for s in state['sensors'].values():
        if q.casefold() not in (s['name']+' '+s['id']).casefold(): continue
        r=copy.deepcopy(s); r['age_seconds']=age(r['observed_at'])
        if r['age_seconds']>max_age or not r['valid'] or (timestamp(r['observed_at'])-now()).total_seconds()>30:
            r.update(valid=False,speed_mph=None,travel_time_seconds=None)
        out.append(r)
    return out
@app.get('/api/traffic/geojson')
async def geojson():
    return {'type':'FeatureCollection','features':[{'type':'Feature','geometry':{'type':'LineString','coordinates':[[p[1],p[0]] for p in s['geometry']]},'properties':{k:v for k,v in s.items() if k!='geometry'}} for s in await sensor_catalog('') if len(s['geometry'])>=2]}
