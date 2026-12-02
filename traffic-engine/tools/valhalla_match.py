"""Export candidate Valhalla directed edges for NYC DOT link shapes. No tile writes."""
import argparse,json,sys,os
import httpx

def match(client,base,geometry):
    payload={'shape':[{'lat':p[0],'lon':p[1]} for p in geometry], 'costing':'truck','shape_match':'map_snap','filters':{'action':'include','attributes':['edge.id','edge.length','edge.names','edge.begin_shape_index','edge.end_shape_index']}}
    r=client.post(base.rstrip('/')+'/trace_attributes',json=payload);r.raise_for_status()
    return r.json().get('edges',[])
def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine',default='http://127.0.0.1:8080');parser.add_argument('--valhalla',required=True);parser.add_argument('--output',default='candidate-edges.json');parser.add_argument('--query',default='');args=parser.parse_args()
    with httpx.Client(timeout=60) as client:
        token=os.environ.get('YLTE_TOKEN')
        if not token: parser.error('Set YLTE_TOKEN for authenticated engine requests')
        r=client.get(args.engine.rstrip('/')+'/api/sensors',params={'q':args.query},headers={'Authorization':'Bearer '+token});r.raise_for_status();output=[]
        for s in r.json():
            if not s['valid'] or len(s['geometry'])<2: continue
            try: output.append({'link_id':s['id'],'name':s['name'],'speed_mph':s['speed_mph'],'observed_at':s['observed_at'],'edges':match(client,args.valhalla,s['geometry']),'verified':False})
            except Exception as e: print(f"{s['id']}: {type(e).__name__}",file=sys.stderr)
    with open(args.output,'w') as f: json.dump(output,f,indent=2)
    print(f'Wrote {len(output)} candidate matches; manually validate before traffic tile ingestion.')
if __name__=='__main__': main()
