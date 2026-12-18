#!/usr/bin/env python3
"""Loopback-only, read-only receiver for MT5 account and market telemetry."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError
from queue import Queue, Full
from threading import Thread
from time import sleep
import json, os, math

HOST = "127.0.0.1"
PORT = int(os.environ.get("FXBOT_BRIDGE_PORT", "8788"))
STATUS_FILE = Path(os.environ.get("FXBOT_STATUS_FILE", "/home/fxbot/data/mt5-status.json"))
SUPABASE_TELEMETRY_URL = os.environ.get("FXBOT_SUPABASE_TELEMETRY_URL", "")
SUPABASE_INGEST_TOKEN = os.environ.get("FXBOT_SUPABASE_INGEST_TOKEN", "")
SUPABASE_EXECUTION_URL = os.environ.get("FXBOT_SUPABASE_EXECUTION_URL", SUPABASE_TELEMETRY_URL.rsplit("/", 1)[0] + "/mt5-execution" if SUPABASE_TELEMETRY_URL else "")
MAX_BODY = 16_384
ALLOWED_SERVER = "FBS-Demo"
MARKET_QUEUE = Queue(maxsize=100)

class Handler(BaseHTTPRequestHandler):
    server_version = "FXBotBridge/0.5"
    def _send(self, status, payload):
        body=json.dumps(payload,separators=(",",":")).encode()
        self.send_response(status); self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(body))); self.send_header("Cache-Control","no-store")
        self.send_header("Connection","close")
        self.end_headers(); self.wfile.write(body)
        self.close_connection = True

    def _forward(self,payload):
        if not SUPABASE_TELEMETRY_URL or not SUPABASE_INGEST_TOKEN: return False
        req=Request(SUPABASE_TELEMETRY_URL,data=json.dumps(payload,separators=(",",":")).encode(),
          headers={"Content-Type":"application/json","Authorization":f"Bearer {SUPABASE_INGEST_TOKEN}"},method="POST")
        try:
            with urlopen(req,timeout=8) as response:
                ok=200 <= response.status < 300
                print("Supabase telemetry forwarded" if ok else f"Supabase HTTP {response.status}",flush=True)
                return ok
        except HTTPError as exc:
            try: detail=exc.read(400).decode("utf-8","replace")
            except Exception: detail=""
            print(f"Supabase telemetry forwarding failed: HTTP {exc.code} type={payload.get('type','heartbeat')} response={detail[:400]}",flush=True)
            return False
        except (URLError,TimeoutError) as exc:
            print(f"Supabase telemetry forwarding failed: {type(exc).__name__}: {exc} type={payload.get('type','heartbeat')}",flush=True)
            return False

    def do_GET(self):
        if self.path=="/health": return self._send(200,{"ok":True,"service":"fxbot-bridge","mode":"read-only"})
        if self.path=="/mt5/status":
            try: state=json.loads(STATUS_FILE.read_text())
            except (OSError,json.JSONDecodeError): return self._send(200,{"connected":False,"reason":"No MT5 heartbeat received"})
            age=datetime.now(timezone.utc).timestamp()-state.get("received_at_epoch",0)
            state["connected"]=age<=45 and state.get("terminal_connected") is True
            state["heartbeat_age_seconds"]=max(0,int(age)); return self._send(200,state)
        if self.path=="/mt5/commands":
            if not SUPABASE_EXECUTION_URL or not SUPABASE_INGEST_TOKEN:
                return self._send(503,{"error":"demo_execution_bridge_not_configured"})
            try: state=json.loads(STATUS_FILE.read_text())
            except (OSError,json.JSONDecodeError): return self._send(503,{"error":"no_verified_mt5_heartbeat"})
            age=datetime.now(timezone.utc).timestamp()-state.get("received_at_epoch",0)
            login=str(state.get("login",""))
            if age>45 or state.get("terminal_connected") is not True:
                return self._send(409,{"error":"stale_or_disconnected_mt5"})
            if state.get("is_demo") is not True or state.get("server")!=ALLOWED_SERVER or state.get("server_matches") is not True:
                return self._send(403,{"error":"fbs_demo_account_required"})
            if not login.isdigit() or not 4<=len(login)<=20:
                return self._send(400,{"error":"invalid_account_login"})
            from urllib.parse import urlencode
            url=SUPABASE_EXECUTION_URL+"?"+urlencode({"account_login":login,"server":ALLOWED_SERVER,"demo":"true"})
            request=Request(url,headers={"Authorization":f"Bearer {SUPABASE_INGEST_TOKEN}"},method="GET")
            try:
                with urlopen(request,timeout=8) as response:
                    return self._send(response.status,json.loads(response.read().decode("utf-8")))
            except HTTPError as exc:
                try: detail=json.loads(exc.read(2048).decode("utf-8","replace"))
                except Exception: detail={"error":"execution_service_error"}
                return self._send(exc.code,detail)
            except (URLError,TimeoutError) as exc:
                print(f"Demo command poll failed: {type(exc).__name__}: {exc}",flush=True)
                return self._send(503,{"error":"execution_service_unavailable"})
        return self._send(404,{"error":"not_found"})

    def do_POST(self):
        if self.path not in ("/mt5/heartbeat","/mt5/market","/mt5/candles","/mt5/deals","/mt5/execution-result"): return self._send(404,{"error":"not_found"})
        try:
            length=int(self.headers.get("Content-Length","0"))
            if length<2 or length>MAX_BODY: return self._send(413,{"error":"invalid_body_size"})
            raw=self.rfile.read(length)
            if len(raw)!=length: return self._send(400,{"error":"incomplete_body"})
            payload=json.loads(raw)
            if self.path=="/mt5/execution-result":
                if not SUPABASE_EXECUTION_URL or not SUPABASE_INGEST_TOKEN:
                    return self._send(503,{"error":"demo_execution_bridge_not_configured"})
                try: state=json.loads(STATUS_FILE.read_text())
                except (OSError,json.JSONDecodeError): return self._send(503,{"error":"no_verified_mt5_heartbeat"})
                age=datetime.now(timezone.utc).timestamp()-state.get("received_at_epoch",0)
                if age>45 or state.get("terminal_connected") is not True:
                    return self._send(409,{"error":"stale_or_disconnected_mt5"})
                if state.get("is_demo") is not True or state.get("server")!=ALLOWED_SERVER or state.get("server_matches") is not True:
                    return self._send(403,{"error":"fbs_demo_account_required"})
                if payload.get("is_demo") is not True or payload.get("server")!=ALLOWED_SERVER or str(payload.get("account_login",""))!=str(state.get("login","")):
                    return self._send(403,{"error":"execution_result_account_mismatch"})
                request=Request(SUPABASE_EXECUTION_URL,data=json.dumps(payload,separators=(",",":")).encode(),
                    headers={"Content-Type":"application/json","Authorization":f"Bearer {SUPABASE_INGEST_TOKEN}"},method="POST")
                try:
                    with urlopen(request,timeout=8) as response:
                        try: detail=json.loads(response.read().decode("utf-8"))
                        except Exception: detail={"accepted":True}
                        return self._send(response.status,detail)
                except HTTPError as exc:
                    try: detail=json.loads(exc.read(2048).decode("utf-8","replace"))
                    except Exception: detail={"error":"execution_service_error"}
                    return self._send(exc.code,detail)
                except (URLError,TimeoutError) as exc:
                    print(f"Demo execution result forwarding failed: {type(exc).__name__}: {exc}",flush=True)
                    return self._send(503,{"error":"execution_service_unavailable"})
            if self.path=="/mt5/heartbeat":
                required={"login","server","currency","balance","equity","is_demo","server_matches","terminal_connected","observed_at"}
                if not required.issubset(payload): return self._send(400,{"error":"missing_fields"})
                if payload["is_demo"] is not True or payload["server"]!=ALLOWED_SERVER or payload["server_matches"] is not True:
                    return self._send(403,{"error":"expected_FBS_Demo"})
                state=dict(payload); state["received_at"]=datetime.now(timezone.utc).isoformat()
                state["received_at_epoch"]=datetime.now(timezone.utc).timestamp()
                STATUS_FILE.parent.mkdir(parents=True,exist_ok=True)
                tmp=STATUS_FILE.with_suffix(".tmp"); tmp.write_text(json.dumps(state,separators=(",",":"))); tmp.replace(STATUS_FILE)
                self._forward(payload); return self._send(202,{"accepted":True,"type":"heartbeat"})
            if payload.get("is_demo") is not True or payload.get("server")!=ALLOWED_SERVER or payload.get("server_matches") is not True:
                return self._send(403,{"error":"demo_market_data_required"})
            if self.path=="/mt5/deals":
                if payload.get("type")!="deal_batch": return self._send(400,{"error":"invalid_deal_batch_type"})
                deals=payload.get("deals")
                if not isinstance(deals,list) or not 1<=len(deals)<=24: return self._send(400,{"error":"invalid_deal_batch"})
                allowed_symbols={"EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","NZDUSD","USDCAD","USDCNH","USDSEK"}
                for item in deals:
                    required_deal=("deal_ticket","order_ticket","symbol","deal_type","entry_type","volume","price","profit","commission","swap","fee","deal_time")
                    if not isinstance(item,dict) or any(k not in item for k in required_deal): return self._send(400,{"error":"incomplete_deal"})
                    if not str(item["deal_ticket"]).isdigit() or (str(item["order_ticket"]) and not str(item["order_ticket"]).isdigit()): return self._send(400,{"error":"invalid_deal_ticket"})
                    if item["symbol"] not in allowed_symbols or item["deal_type"] not in ("buy","sell") or item["entry_type"] not in ("in","out","inout","out_by","unknown"): return self._send(400,{"error":"invalid_deal_identity"})
                    for key in required_deal[5:]:
                        if not isinstance(item[key],(int,float)) or not math.isfinite(item[key]): return self._send(400,{"error":"invalid_deal_numeric_field"})
                    if item["volume"]<=0 or item["price"]<=0 or item["deal_time"]<=0: return self._send(400,{"error":"invalid_deal_values"})
                try: MARKET_QUEUE.put_nowait(payload)
                except Full:
                    print("Deal telemetry queue full; batch rejected",flush=True)
                    return self._send(503,{"error":"market_queue_full"})
                print(f"Accepted MT5 demo deal batch: deals={len(deals)} bytes={length}",flush=True)
                return self._send(202,{"accepted":True,"type":"deal_batch","deals":len(deals)})
            if self.path=="/mt5/candles":
                if payload.get("type")!="candle_batch": return self._send(400,{"error":"invalid_candle_batch_type"})
                candles=payload.get("candles")
                if not isinstance(candles,list) or not 1<=len(candles)<=24: return self._send(400,{"error":"invalid_candle_batch"})
                for item in candles:
                    required_candle=("symbol","timeframe","candle_open","open","high","low","close","tick_volume","spread_points")
                    if not isinstance(item,dict) or any(k not in item for k in required_candle): return self._send(400,{"error":"incomplete_candle"})
                    if item["timeframe"]!="M5" or not isinstance(item["symbol"],str) or not 1<=len(item["symbol"])<=32: return self._send(400,{"error":"invalid_candle_identity"})
                    for key in required_candle[2:]:
                        if not isinstance(item[key],(int,float)) or not math.isfinite(item[key]): return self._send(400,{"error":"invalid_candle_numeric_field"})
                    if item["candle_open"]<=0 or min(item["open"],item["high"],item["low"],item["close"])<=0 or item["high"]<max(item["open"],item["close"],item["low"]) or item["low"]>min(item["open"],item["close"],item["high"]) or item["tick_volume"]<0 or item["spread_points"]<0:
                        return self._send(400,{"error":"invalid_candle_ohlc"})
                try: MARKET_QUEUE.put_nowait(payload)
                except Full:
                    print("Candle telemetry queue full; batch rejected",flush=True)
                    return self._send(503,{"error":"market_queue_full"})
                print(f"Accepted MT5 candle batch: candles={len(candles)} bytes={length}",flush=True)
                return self._send(202,{"accepted":True,"type":"candle_batch","candles":len(candles)})
            if payload.get("type")!="market_batch": return self._send(400,{"error":"invalid_market_batch_type"})
            symbols=payload.get("symbols")
            if not isinstance(symbols,list) or not 1<=len(symbols)<=12: return self._send(400,{"error":"invalid_symbol_batch"})
            required=("symbol","bid","ask","quote_time","point_size","digits","spread_points","tick_size","tick_value","tick_value_profit","tick_value_loss","contract_size","swap_long","swap_short","swap_mode","swap_rollover_3days","swap_sunday","swap_monday","swap_tuesday","swap_wednesday","swap_thursday","swap_friday","swap_saturday","volume_min","volume_max","volume_step","stops_level_points","trade_mode","margin_required")
            for item in symbols:
                if not isinstance(item,dict) or any(k not in item for k in required): return self._send(400,{"error":"incomplete_symbol"})
                if not isinstance(item["symbol"],str) or not 1<=len(item["symbol"])<=32: return self._send(400,{"error":"invalid_symbol"})
                for key in required[1:]:
                    if not isinstance(item[key],(int,float)) or not math.isfinite(item[key]): return self._send(400,{"error":"invalid_numeric_symbol_field"})
                if item["bid"]<=0 or item["ask"]<item["bid"] or item["point_size"]<=0 or item["tick_size"]<=0 or item["tick_value"]<=0 or item["volume_min"]<=0 or item["volume_step"]<=0 or item["volume_max"]<item["volume_min"]:
                    return self._send(400,{"error":"invalid_symbol_specification"})
            try:
                MARKET_QUEUE.put_nowait(payload)
            except Full:
                print("Market telemetry queue full; batch rejected",flush=True)
                return self._send(503,{"error":"market_queue_full"})
            print(f"Accepted MT5 market batch: symbols={len(symbols)} bytes={length}",flush=True)
            return self._send(202,{"accepted":True,"type":"market_batch","symbols":len(symbols)})
        except (ValueError,TypeError,json.JSONDecodeError): return self._send(400,{"error":"invalid_json"})

    def log_message(self,fmt,*args): print("%s - %s"%(self.log_date_time_string(),fmt%args),flush=True)

def market_forward_worker():
    while True:
        payload=MARKET_QUEUE.get()
        try:
            delivered=False
            for attempt in range(1,4):
                if Handler._forward(None,payload):
                    delivered=True
                    break
                if attempt<3: sleep(attempt)
            if not delivered: print(f"Telemetry delivery failed after 3 attempts: type={payload.get('type','unknown')}",flush=True)
        finally:
            MARKET_QUEUE.task_done()

if __name__=="__main__":
    Thread(target=market_forward_worker,daemon=True,name="market-forwarder").start()
    print(f"FXBot bridge listening on http://{HOST}:{PORT} (loopback only, read-only)",flush=True)
    ThreadingHTTPServer((HOST,PORT),Handler).serve_forever()
