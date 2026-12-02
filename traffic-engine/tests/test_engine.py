import os,tempfile,unittest,asyncio,json
from datetime import datetime,timezone,timedelta
from unittest.mock import patch,AsyncMock
from pathlib import Path
from urllib.parse import parse_qs,urlparse
from app.core import latest_sensors,aggregate,route_url,choose_card,match_events,parse_card,now
from app.security import authorized,service_token
from app import main,providers
from fastapi.testclient import TestClient
from pydantic import ValidationError
import httpx

NOW=datetime(2026,12,2,13,0,tzinfo=timezone.utc)
TOKEN='x'*48

def row(i='1',age=0,status='0',time='120',speed='30',at=NOW):
    return {'link_id':i,'data_as_of':(at-timedelta(seconds=age)).isoformat(),'status':status,'speed':speed,'travel_time':time,'link_name':'I-95 E','link_points':'40.85,-73.97 40.85,-73.95'}
def definition():
    return {'name':'Corridor','points':[[40.85,-73.97],[40.85,-73.95]],'forward':{'label':'Eastbound','link_ids':['1'],'baseline_seconds':60,'incident_direction':'Eastbound'},'reverse':{'label':'Westbound','link_ids':['2'],'baseline_seconds':60,'incident_direction':'Westbound'},'incident_road':'I-95'}

class CoreTests(unittest.TestCase):
    def test_complete(self):
        r=aggregate(['1','2'],latest_sensors([row(),row('2',time='240',speed='15')]),180,at=NOW)
        self.assertEqual(r['travel_time_seconds'],360); self.assertEqual(r['delay_seconds'],180); self.assertEqual(r['average_speed_mph'],20)
        self.assertFalse(r['route_verified']); self.assertTrue(r['sensor_coverage_complete'])
    def test_partial_stale_invalid(self):
        for bad in [row('2',age=1000),row('2',age=-31),row('2',status='-101'),row('2',time='0'),row('2',speed='nan'),row('2',speed='0'),row('2',speed='121'),row('2',speed=True)]:
            r=aggregate(['1','2'],latest_sensors([row(),bad]),at=NOW)
            self.assertEqual(r['status'],'partial'); self.assertIsNone(r['travel_time_seconds']); self.assertEqual(r['coverage'],.5)
    def test_latest_invalid_not_hidden(self):
        for rows in ([row(age=60),row(status='-101')],[row(),row(status='-101')],[row(status='-101'),row()]):
            self.assertFalse(latest_sensors(rows)['1']['valid'])
    def test_malformed_sensors(self):
        self.assertEqual(set(latest_sensors([None,{},row(),{**row('2'),'data_as_of':'bad'}])),{'1'})
    def test_google_reverse(self):
        c={'points':[[1,2],[3,4],[5,6],[7,8]]}; q=parse_qs(urlparse(route_url(c,'reverse')).query); self.assertEqual(q['origin'],['7,8']);self.assertEqual(q['waypoints'],['5,6|3,4'])
    def test_google_parse(self):
        r=choose_card(['15 min\n8 mi\nvia I-80','1 hr 5 min\n20 mi\nvia I-95'],'I-95'); self.assertEqual(r['travel_time_seconds'],3900);self.assertEqual(r['distance_miles'],20)
        for cards in [['24 min\n1 mi\nvia I-80'],['24 min\n1 mi\nvia I-950'],['24 min\n1 mi\nvia I-95','25 min\n1 mi\nvia I-95']]:
            with self.assertRaises(ValueError): choose_card(cards,'I-95')
    def test_google_reject_bad_card(self):
        for x in ['No results','5 min\n100 mi','0 min\n2 mi','5 min\n1..2 mi','5 min\n0 mi']:
            self.assertIsNone(parse_card(x))
    def test_incidents(self):
        c=definition();e={'ID':1,'Latitude':40.85,'Longitude':-73.96,'DirectionOfTravel':'Eastbound','RoadwayName':'I-95','EventType':'Accident'}
        self.assertEqual(len(match_events([e,e,None],c,'forward')),1); self.assertEqual(match_events([e],c,'reverse'),[])
        self.assertEqual(match_events([{**e,'DirectionOfTravel':'Both Directions'}],c,'reverse')[0]['match'],'possible')
        self.assertEqual(match_events([{**e,'RoadwayName':'I-950'}],c,'forward'),[])
        self.assertEqual(match_events([{**e,'Longitude':-74.5}],c,'forward'),[])
    def test_input_validation(self):
        for change in [{'points':[[40,0],[40,0]]},{'points':[[91,0],[40,0]]},{'points':[[float('nan'),0],[40,0]]},{'reverse':{'label':'West','link_ids':['1']}},{'forward':{'label':'East'},'reverse':{'label':'West'}},{'extra':True},{'provider':'google_browser'}]:
            with self.assertRaises(ValidationError): main.Corridor.model_validate({**definition(),**change})
    def test_one_way_corridor(self):
        c=main.Corridor.model_validate({**definition(),'reverse':{'label':'West'}})
        self.assertEqual(c.reverse.link_ids,[])
        r=aggregate([],latest_sensors([row()]),at=NOW)
        self.assertEqual(r['status'],'not_configured'); self.assertIsNone(r['coverage']); self.assertIsNone(r['travel_time_seconds'])
    def test_settings_validation(self):
        for data in [{'google_auto':True},{'google_auto':True,'google_enabled':True,'interval_seconds':60},{'interval_seconds':1000,'max_age_seconds':60},{'event_key':'secret'}]:
            with self.assertRaises(ValidationError): main.Settings.model_validate(data)

class SecurityTests(unittest.TestCase):
    def test_token(self):
        with tempfile.TemporaryDirectory() as d,patch.dict(os.environ,{'YLTE_TOKEN':'','YLTE_TOKEN_FILE':''}):
            p=Path(d);t=service_token(p);self.assertGreaterEqual(len(t),32);self.assertEqual(t,service_token(p));self.assertEqual((p/'service-token').stat().st_mode&0o777,0o600)
            self.assertTrue(authorized('Bearer '+t,t));self.assertFalse(authorized('Basic '+t,t));self.assertFalse(authorized('Bearer wrong',t));self.assertFalse(authorized(None,t))
            (p/'service-token').chmod(0o644)
            with self.assertRaises(RuntimeError): service_token(p)
    def test_short_token(self):
        with tempfile.TemporaryDirectory() as d,patch.dict(os.environ,{'YLTE_TOKEN':'short','YLTE_TOKEN_FILE':''}):
            with self.assertRaises(RuntimeError): service_token(Path(d))

class APITests(unittest.TestCase):
    def setUp(self):
        from contextlib import ExitStack
        self.stack=ExitStack();self.addCleanup(self.stack.close)
        d=self.stack.enter_context(tempfile.TemporaryDirectory());self.db=Path(d)/'test.db'
        self.stack.enter_context(patch.object(main,'DB',self.db));self.stack.enter_context(patch.dict(os.environ,{'YLTE_DISABLE_WORKER':'1','YLTE_TOKEN':TOKEN,'YLTE_TOKEN_FILE':'','YLTE_DEMO':'0','YLTE_GOOGLE_AUTHORIZED':'0','YLTE_511NY_KEY':'','YLTE_511NY_KEY_FILE':''}))
        self.fetch=self.stack.enter_context(patch.object(main,'fetch_nyc',AsyncMock(return_value=latest_sensors([row(at=now()),row('2',time='180',at=now())]))))
        self.c=self.stack.enter_context(TestClient(main.app,headers={'Authorization':'Bearer '+TOKEN}))
    def create(self,body=None):
        r=self.c.post('/api/corridors',json=body or definition());self.assertEqual(r.status_code,201,r.text);return r.json()['id']
    def test_auth_and_body_limit(self):
        for endpoint in ['/api/corridors','/api/settings','/api/health','/openapi.json','/api/traffic/geojson']:
            self.assertEqual(self.c.get(endpoint,headers={'Authorization':'Bearer bad'}).status_code,401)
        self.assertEqual(self.c.get('/healthz',headers={'Authorization':''}).status_code,200)
        self.assertEqual(self.c.post('/api/corridors',content=b'x'*65537).status_code,413)
        self.assertEqual(self.c.get('/').json()['version'],'0.2.1')
    def test_api_flow(self):
        self.assertEqual(self.c.get('/api/corridors').json(),[])
        i=self.create(); r=self.c.post(f'/api/corridors/{i}/refresh');self.assertEqual(r.status_code,200,r.text)
        s=r.json();self.assertEqual(s['forward']['travel_time_seconds'],120);self.assertEqual(s['reverse']['travel_time_seconds'],180);self.assertEqual(s['forward']['incident_status'],'not_configured');self.assertIsNone(s['forward']['incident_count'])
        self.assertEqual(len(self.c.get(f'/api/corridors/{i}/history').json()),1)
        self.assertEqual(self.c.get('/api/corridors/live').json()[0]['reverse']['travel_time_seconds'],180)
        self.assertEqual(self.c.get('/api/traffic/geojson').json()['features'][0]['geometry']['coordinates'][0],[-73.97,40.85])
        self.assertEqual(self.c.delete(f'/api/corridors/{i}').status_code,200); self.assertEqual(self.c.get(f'/api/corridors/{i}/live').status_code,404)
    def test_stale_values_null(self):
        i=self.create();self.c.post(f'/api/corridors/{i}/refresh')
        main.state['latest'][i]['forward']['observed_at']=(now()-timedelta(hours=1)).isoformat()
        main.state['latest'][i]['forward']['incidents_checked_at']=(now()-timedelta(hours=1)).isoformat()
        r=self.c.get(f'/api/corridors/{i}/live').json()['forward'];self.assertEqual(r['status'],'stale');self.assertIsNone(r['travel_time_seconds']);self.assertIsNone(r['average_speed_mph']);self.assertEqual(r['incident_status'],'stale')
    def test_failed_feed_clears_cache(self):
        i=self.create();self.c.post('/api/refresh');self.fetch.side_effect=RuntimeError('secret text')
        main.state['last_manual']=-1e9;self.c.post('/api/refresh');self.assertEqual(self.c.get('/api/sensors').json(),[])
        self.assertEqual(self.c.get(f'/api/corridors/{i}/live').json()['forward']['status'],'unavailable');self.assertNotIn('secret text',self.c.get('/api/health').text);self.assertEqual(self.c.get('/api/health').json()['status'],'degraded')
    def test_cooldown(self):
        self.assertEqual(self.c.post('/api/refresh').status_code,200);r=self.c.post('/api/refresh');self.assertEqual(r.status_code,429);self.assertIn('Retry-After',r.headers)
    def test_busy(self):
        async def check():
            async with main.lock:
                with self.assertRaises(main.HTTPException) as exc: await main.poll(manual=True)
                self.assertEqual(exc.exception.status_code,409)
        asyncio.run(check())
    def test_google_and_demo_default_off(self):
        self.assertEqual(self.c.put('/api/settings',json={'google_enabled':True}).status_code,403)
        self.assertEqual(self.c.post('/api/corridors',json={**definition(),'provider':'demo'}).status_code,403)
        self.assertEqual(self.c.put('/api/settings',json={'event_key':'secret'}).status_code,422)
    def test_update_clears_history(self):
        i=self.create();self.c.post('/api/refresh');self.assertEqual(self.c.put(f'/api/corridors/{i}',json=definition()).status_code,200);self.assertEqual(self.c.get(f'/api/corridors/{i}/history').json(),[])
    def test_history_bounds(self):
        i=self.create();self.assertEqual(self.c.get(f'/api/corridors/{i}/history?limit=100000').status_code,422)
    def test_incident_failure_is_not_no_accidents(self):
        i=self.create()
        with patch.dict(os.environ,{'YLTE_511NY_KEY':'secret'}),patch.object(main,'fetch_events',AsyncMock(side_effect=RuntimeError('secret'))):
            self.c.post('/api/refresh');r=self.c.get(f'/api/corridors/{i}/live').json()['forward'];self.assertEqual(r['incident_status'],'error');self.assertIsNone(r['incident_count']);self.assertNotIn('secret',self.c.get('/api/settings').text)
    def test_google_authorized_mock(self):
        main.state['google_authorized']=True
        body=definition();body['provider']='google_browser'
        for d in ('forward','reverse'):
            body[d].update(google_road='I-95',expected_distance_miles=2)
        i=self.create(body)
        self.assertEqual(self.c.put('/api/settings',json={'google_enabled':True}).status_code,200)
        fake={'source':'google_browser','status':'unverified_route','route_verified':False,'travel_time_seconds':120,'observed_at':now().isoformat(),'segments':[]}
        with patch.object(main,'google_browser',AsyncMock(return_value=fake)) as browser:
            r=self.c.post(f'/api/corridors/{i}/refresh');self.assertEqual(r.status_code,200);self.assertEqual(browser.await_count,2)
        self.assertEqual(self.c.get(f'/api/corridors/{i}/history').json(),[])
    def test_unreadable_incident_key_does_not_stop_polling(self):
        i=self.create()
        with patch.dict(os.environ,{'YLTE_511NY_KEY_FILE':'/nonexistent/511ny'}):
            r=self.c.post(f'/api/corridors/{i}/refresh'); self.assertEqual(r.status_code,200,r.text)
            self.assertEqual(r.json()['forward']['travel_time_seconds'],120); self.assertEqual(r.json()['forward']['incident_status'],'error')
            self.assertFalse(self.c.get('/api/settings').json()['event_key_configured'])
    def test_unrefreshed_reading_keeps_label(self):
        i=self.create(); self.assertEqual(self.c.get(f'/api/corridors/{i}/live').json()['forward']['label'],'Eastbound')
    def test_history_tolerates_partial_rows(self):
        i=self.create(); main.store_snapshot(i,{'checked_at':now().isoformat(),'forward':{},'reverse':{}})
        with main.connect() as c: c.execute("UPDATE snapshots SET body='{}' WHERE corridor_id=?",(i,))
        self.assertEqual(self.c.get(f'/api/corridors/{i}/history').status_code,200)
    def test_history_retention(self):
        i=self.create();main.store_snapshot(i,{'checked_at':(now()-timedelta(days=31)).isoformat(),'forward':{},'reverse':{}});main.prune(30);self.assertEqual(self.c.get(f'/api/corridors/{i}/history').json(),[])

class ProviderTests(unittest.IsolatedAsyncioTestCase):
    async def test_schema(self):
        with patch.object(providers,'fetch_json',AsyncMock(return_value=[{}])):
            with self.assertRaises(providers.FeedError): await providers.fetch_nyc()
            with self.assertRaises(providers.FeedError): await providers.fetch_events('key')
    async def test_http_error_redirect_malformed_oversized(self):
        real=httpx.AsyncClient
        for response in [httpx.Response(302,headers={'Location':'https://example.com'}),httpx.Response(429),httpx.Response(200,json={'wrong':[]}),httpx.Response(200,content=b'x'*100)]:
            with patch.object(providers,'MAX_BYTES',80),patch.object(providers.httpx,'AsyncClient',side_effect=lambda **kw:real(transport=httpx.MockTransport(lambda req:response),**kw)):
                with self.assertRaises(providers.FeedError): await providers.fetch_json(providers.NYC,{})
    async def test_socrata_token_header(self):
        seen={}
        real=httpx.AsyncClient
        def handler(req):
            seen['token']=req.headers.get('X-App-Token'); return httpx.Response(200,json=[row()])
        with patch.dict(os.environ,{'YLTE_SOCRATA_APP_TOKEN':'abc','YLTE_SOCRATA_APP_TOKEN_FILE':''}),patch.object(providers.httpx,'AsyncClient',side_effect=lambda **kw:real(transport=httpx.MockTransport(handler),**kw)):
            await providers.fetch_nyc()
        self.assertEqual(seen['token'],'abc')
    async def test_success(self):
        real=httpx.AsyncClient
        with patch.object(providers.httpx,'AsyncClient',side_effect=lambda **kw:real(transport=httpx.MockTransport(lambda req:httpx.Response(200,json=[row()])),**kw)):
            self.assertIn('1',await providers.fetch_nyc())

if __name__=='__main__': unittest.main()
