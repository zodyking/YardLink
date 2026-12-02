import asyncio
import json
import httpx
from .core import latest_sensors, route_url, choose_card, now, number
from .security import read_secret, SecretUnavailable

NYC='https://data.cityofnewyork.us/resource/i4gi-tjb9.json'
EVENTS='https://prod-ny.ibi511.com/api/getevents'
MAX_BYTES=16*1024*1024

class FeedError(Exception):
    pass

async def fetch_json(url, params, headers=None):
    # Fixed upstream hosts, no redirects or ambient proxy credentials. Bounded
    # decompressed payload and wall-clock timeout, including slow streams.
    async with asyncio.timeout(35):
        async with httpx.AsyncClient(timeout=httpx.Timeout(15,connect=8),follow_redirects=False,trust_env=False) as client:
            async with client.stream('GET',url,params=params,headers={'Accept':'application/json',**(headers or {})}) as r:
                if r.status_code != 200:
                    raise FeedError(f'HTTP {r.status_code}')
                body=bytearray()
                async for chunk in r.aiter_bytes():
                    body.extend(chunk)
                    if len(body)>MAX_BYTES: raise FeedError('Response too large')
    data=json.loads(body)
    if not isinstance(data,list) or len(data)>20000 or any(not isinstance(x,dict) for x in data):
        raise FeedError('Unexpected feed schema')
    return data

def socrata_headers():
    # Optional free NYC Open Data app token: raises the anonymous rate limit.
    try: token=read_secret('YLTE_SOCRATA_APP_TOKEN')
    except SecretUnavailable: token=''
    return {'X-App-Token':token} if token else {}

async def fetch_nyc():
    rows=await fetch_json(NYC,{'$limit':5000,'$order':'data_as_of DESC'},socrata_headers())
    sensors=latest_sensors(rows)
    if not sensors: raise FeedError('No parseable sensor records')
    return sensors

async def fetch_events(key):
    events=await fetch_json(EVENTS,{'key':key,'format':'json'})
    for e in events:
        lat,lon=number(e.get('Latitude')),number(e.get('Longitude'))
        if lat is None or lon is None or not (-90<=lat<=90 and -180<=lon<=180) or not isinstance(e.get('EventType'),str):
            raise FeedError('Unexpected event schema')
    return events

async def google_browser(c,direction):
    # Experimental authorized-use-only collector. No stealth, access-control
    # bypass, or disabling Chromium sandbox. Fail closed on changed DOM.
    from playwright.async_api import async_playwright
    from urllib.parse import urlparse
    async with asyncio.timeout(80):
        async with async_playwright() as p:
            browser=await p.chromium.launch(headless=True,chromium_sandbox=True,timeout=15000)
            try:
                context=await browser.new_context(locale='en-US',service_workers='block',accept_downloads=False)
                # Restrict browser network requests to Google service domains.
                async def restrict(route):
                    u=urlparse(route.request.url); host=u.hostname or ''
                    allowed=any(host==d or host.endswith('.'+d) for d in ('google.com','gstatic.com','googleapis.com','googleusercontent.com'))
                    if u.scheme=='https' and allowed and u.port in (None,443): await route.continue_()
                    else: await route.abort()
                await context.route('**/*',restrict)
                page=await context.new_page()
                await page.goto(route_url(c,direction),wait_until='domcontentloaded',timeout=35000)
                if urlparse(page.url).hostname!='www.google.com': raise FeedError('Unexpected browser destination')
                cards=page.locator('[id^="section-directions-trip-"]')
                await cards.first.wait_for(state='visible',timeout=20000)
                texts=[]
                for card in (await cards.all())[:10]:
                    if await card.is_visible(): texts.append(await card.inner_text(timeout=2000))
                result=choose_card(texts,c[direction].get('google_road',''))
                seconds=result['travel_time_seconds']
                expected=c[direction].get('expected_distance_miles')
                if expected and abs(result['distance_miles']-expected)>max(.15,expected*.20):
                    raise FeedError('Route distance differs from configured corridor')
                # No raw card text persisted or exposed.
                result.pop('route_text',None)
                return {**result,'source':'google_browser','status':'unverified_route','route_verified':False,'baseline_seconds':None,'delay_seconds':None,'coverage':None,'observed_at':now().isoformat(),'segments':[],'average_speed_mph':round(result['distance_miles']*3600/seconds,1)}
            finally:
                await browser.close()
