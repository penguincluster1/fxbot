#property strict
#property version   "0.132"
#property description "FXBot FBS-Demo bridge. Executes only server-issued, risk-checked demo commands; live trading is forbidden."
#include <Trade/Trade.mqh>

input string BridgeBaseUrl = "http://127.0.0.1:8788";
input int HeartbeatSeconds = 15;
input int MarketSeconds = 5;
input int MaxSymbolsPerBatch = 12;
input int CandleBatchSeconds = 15;
input int ExecutionPollSeconds = 5;
CTrade g_trade;
void PollExecutionCommand();
int g_market_selected=0, g_market_valid=0, g_market_result=0, g_market_error=0, g_market_bytes=0;
long g_market_diag_time=0;
datetime g_eurusd_backfill_before=0;
int g_recent_repair_shift=25;
bool g_eurusd_backfill_done=false;

string JsonEscape(const string value)
{
   string out=value;
   StringReplace(out,"\\","\\\\");
   StringReplace(out,"\"","\\\"");
   StringReplace(out,"\r"," ");
   StringReplace(out,"\n"," ");
   return out;
}
bool IsExpectedDemo()
{
   return AccountInfoInteger(ACCOUNT_TRADE_MODE)==ACCOUNT_TRADE_MODE_DEMO &&
          AccountInfoString(ACCOUNT_SERVER)=="FBS-Demo";
}

bool GetBrokerUtcOffsetSeconds(int &offset_seconds)
{
   // TimeCurrent() may freeze at the last Friday quote while GMT advances.
   // TimeTradeServer() is the terminal's continuously estimated server clock.
   datetime server_now=TimeTradeServer();
   datetime utc_now=TimeGMT();
   if(server_now<=0 || utc_now<=0) return false;
   long difference=(long)server_now-(long)utc_now;
   if(difference < -14*60*60 || difference > 14*60*60)
   {
      PrintFormat("FXBot broker UTC offset rejected: %I64d seconds; check terminal clock/server time",difference);
      return false;
   }
   long rounded=(long)MathRound((double)difference/900.0)*900;
   if(MathAbs((double)(difference-rounded))>90.0) return false;
   offset_seconds=(int)rounded;
   return true;
}

int OnInit()
{
   if(!EventSetTimer(5)) return INIT_FAILED;
   g_trade.SetExpertMagicNumber(661218);
   g_trade.SetDeviationInPoints(10);
   Print("FXBot FBS-Demo bridge started. Execution requires a server-issued command and all server/local risk gates.");
   SymbolSelect("EURUSD",true);
   SendHeartbeat();
   SendMarketBatch();
   SendCandleBatch();
   SendDealBatch();
   return INIT_SUCCEEDED;
}
void OnDeinit(const int reason){ EventKillTimer(); }
#define FXBOT_VERSION "0.132"
string stop_events[24];
datetime event_times[24];
long event_logins[24];
int event_index=0;

bool ProtectionReady()
{
   return IsExpectedDemo() && AccountInfoString(ACCOUNT_CURRENCY)=="USD" &&
      AccountInfoInteger(ACCOUNT_MARGIN_MODE)==ACCOUNT_MARGIN_MODE_RETAIL_HEDGING &&
      TerminalInfoInteger(TERMINAL_CONNECTED) && TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) &&
      MQLInfoInteger(MQL_TRADE_ALLOWED) && AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) &&
      AccountInfoInteger(ACCOUNT_TRADE_EXPERT);
}
string StopEvents(long login)
{
   string rows="";
   for(int i=0;i<24;i++)
   {
      if(event_logins[i]!=login || event_times[i]==0 || TimeGMT()-event_times[i]>120) continue;
      if(rows!="") rows+=",";
      rows+=stop_events[i];
   }
   return "["+rows+"]";
}
// Only tighten the stop on an existing FXBot experiment ticket.
void ProtectDemoProfits()
{
   if(!ProtectionReady()) return;
   string symbol="EURUSD";
   double point=SymbolInfoDouble(symbol,SYMBOL_POINT);
   double step=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_SIZE);
   if(point<=0 || step<=0) return;
   int digits=(int)SymbolInfoInteger(symbol,SYMBOL_DIGITS);
   double buffer=point*(2+MathMax(SymbolInfoInteger(symbol,SYMBOL_TRADE_STOPS_LEVEL),
                                 SymbolInfoInteger(symbol,SYMBOL_TRADE_FREEZE_LEVEL)));
   for(int i=PositionsTotal()-1;i>=0;i--)
   {
      ulong ticket=PositionGetTicket(i);
      if(ticket==0 || PositionGetString(POSITION_SYMBOL)!=symbol ||
         PositionGetInteger(POSITION_MAGIC)!=661218 ||
         StringFind(PositionGetString(POSITION_COMMENT),"FXBexp-v1-")!=0) continue;
      MqlTick tick;
      if(!SymbolInfoTick(symbol,tick) || tick.bid<=0 || tick.ask<tick.bid ||
         MathAbs((double)(TimeTradeServer()-tick.time))>10) continue;
      double entry=PositionGetDouble(POSITION_PRICE_OPEN),sl=PositionGetDouble(POSITION_SL);
      double tp=PositionGetDouble(POSITION_TP);
      bool buy=PositionGetInteger(POSITION_TYPE)==POSITION_TYPE_BUY;
      double sign=buy?1.0:-1.0,mark=buy?tick.bid:tick.ask;
      double goal=sign*(tp-entry),gain=sign*(mark-entry);
      if(entry<=0 || sl<=0 || tp<=0 || goal<=0 || gain<0.60*goal ||
         sign*(tp-mark)<=buffer || sign*(mark-sl)<=buffer) continue;
      double lock=MathMax(0.25*gain,gain-0.35*goal);
      double raw=entry+sign*lock;
      double next=NormalizeDouble((buy?MathFloor(raw/step):MathCeil(raw/step))*step,digits);
      if(sign*(next-entry)<=0 || sign*(next-sl)<step || sign*(mark-next)<=buffer) continue;
      if(!IsExpectedDemo() || !PositionSelectByTicket(ticket) ||
         PositionGetDouble(POSITION_SL)!=sl || PositionGetDouble(POSITION_TP)!=tp) continue;
      ResetLastError();
      bool ok=g_trade.PositionModify(ticket,next,tp);
      int last_error=GetLastError();
      uint code=g_trade.ResultRetcode();
      double observed=0;
      if(PositionSelectByTicket(ticket)) observed=PositionGetDouble(POSITION_SL);
      int slot=event_index;
      event_index=(event_index+1)%24;
      event_times[slot]=TimeGMT();
      event_logins[slot]=AccountInfoInteger(ACCOUNT_LOGIN);
      stop_events[slot]=StringFormat("{\"ticket\":\"%I64u\",\"at\":%I64d,\"side\":\"%s\",\"previous_sl\":%.8f,\"requested_sl\":%.8f,\"observed_sl\":%.8f,\"entry_price\":%.8f,\"mark_price\":%.8f,\"take_profit\":%.8f,\"retcode\":%u,\"terminal_error\":%d,\"ok\":%s}",
         ticket,event_times[slot],buy?"buy":"sell",sl,next,observed,entry,mark,tp,code,last_error,ok?"true":"false");

      PrintFormat("FXBot profit protection ticket=%I64u SL=%f success=%d retcode=%u",
         ticket,next,(int)(ok && g_trade.ResultRetcode()==TRADE_RETCODE_DONE),g_trade.ResultRetcode());
   }
}

void OnTimer()
{
   ProtectDemoProfits();
   SendHeartbeat();
   static datetime last_market=0;
   static datetime last_candle=0;
   static datetime last_deals=0;
   if(TimeLocal()-last_market>=MathMax(5,MarketSeconds))
   {
      SendMarketBatch();
      last_market=TimeLocal();
   }
   if(TimeLocal()-last_candle>=MathMax(15,CandleBatchSeconds))
   {
      SendCandleBatch();
      last_candle=TimeLocal();
   }
   if(TimeLocal()-last_deals>=60)
   {
      SendDealBatch();
      last_deals=TimeLocal();
   }
   static datetime last_execution=0;
   if(TimeLocal()-last_execution>=MathMax(2,ExecutionPollSeconds))
   {
      PollExecutionCommand();
      last_execution=TimeLocal();
   }
}

bool PostJson(const string path,const string payload)
{
   char data[],result[];
   string result_headers;
   int copied=StringToCharArray(payload,data,0,WHOLE_ARRAY,CP_UTF8);
   if(copied<=1)
   {
      PrintFormat("FXBot telemetry %s aborted: payload conversion failed (copied=%d, array=%d, chars=%d)",
                  path,copied,ArraySize(data),StringLen(payload));
      return false;
   }
   int resize_result=ArrayResize(data,copied-1);
   if(resize_result!=copied-1)
   {
      PrintFormat("FXBot telemetry %s aborted: request array resize failed (copied=%d, resized=%d, error=%d)",
                  path,copied,resize_result,GetLastError());
      return false;
   }
   string headers="Content-Type: application/json\r\n";
   ResetLastError();
   int code=WebRequest("POST",BridgeBaseUrl+path,headers,7000,data,result,result_headers);
   int request_error=GetLastError();
   if(path=="/mt5/market"){ g_market_result=code; g_market_error=request_error; g_market_bytes=ArraySize(data); g_market_diag_time=TimeGMT(); }
   PrintFormat("FXBot telemetry %s request diagnostics: chars=%d bytes=%d copied=%d result=%d error=%d",
               path,StringLen(payload),ArraySize(data),copied,code,request_error);
   if(code<200 || code>=300)
   {
      PrintFormat("FXBot telemetry POST %s failed: HTTP=%d error=%d response=%s",
                  path,code,request_error,CharArrayToString(result));
      return false;
   }
   return true;
}

// Conservative risk of all existing FXBot EURUSD positions to their stop,
// taking the larger loss from entry or present executable price. Includes a
// ten-point adverse exit reserve; server adds configured cost allowances.
bool ReadFxExposure(int &count,double &stop_risk,double &total_volume,double &margin_used,int &pending)
{
   count=PositionsTotal();
   pending=OrdersTotal();
   stop_risk=0.0;
   total_volume=0.0;
   margin_used=AccountInfoDouble(ACCOUNT_MARGIN);
   if(!MathIsValidNumber(margin_used) || margin_used<0) return false;
   for(int i=0;i<count;i++)
   {
      if(PositionGetTicket(i)==0 || PositionGetString(POSITION_SYMBOL)!="EURUSD" ||
         PositionGetInteger(POSITION_MAGIC)!=661218) return false;
      long type=PositionGetInteger(POSITION_TYPE);
      double volume=PositionGetDouble(POSITION_VOLUME), entry=PositionGetDouble(POSITION_PRICE_OPEN);
      double stop=PositionGetDouble(POSITION_SL);
      double point=SymbolInfoDouble("EURUSD",SYMBOL_POINT);
      MqlTick tick;
      if((type!=POSITION_TYPE_BUY && type!=POSITION_TYPE_SELL) ||
         !MathIsValidNumber(volume) || !MathIsValidNumber(entry) || !MathIsValidNumber(stop) ||
         volume<=0 || entry<=0 || stop<=0 || point<=0 ||
         !SymbolInfoTick("EURUSD",tick) || tick.bid<=0 || tick.ask<tick.bid) return false;
      bool buy=(type==POSITION_TYPE_BUY);
      double mark=(buy?tick.bid:tick.ask), adverse_stop=stop+(buy?-10.0:10.0)*point;
      if(adverse_stop<=0 || (buy && stop>=mark) || (!buy && stop<=mark)) return false;
      ENUM_ORDER_TYPE kind=(buy?ORDER_TYPE_BUY:ORDER_TYPE_SELL);
      double entry_result=0.0, mark_result=0.0;
      if(!OrderCalcProfit(kind,"EURUSD",volume,entry,adverse_stop,entry_result) ||
         !OrderCalcProfit(kind,"EURUSD",volume,mark,adverse_stop,mark_result) ||
         !MathIsValidNumber(entry_result) || !MathIsValidNumber(mark_result)) return false;
      stop_risk+=MathMax(0.0,MathMax(-entry_result,-mark_result));
      total_volume+=volume;
   }
   return count==PositionsTotal() && pending==OrdersTotal() &&
          MathIsValidNumber(stop_risk) && MathIsValidNumber(total_volume);
}

void SendHeartbeat()
{
   string server=AccountInfoString(ACCOUNT_SERVER);
   long login=AccountInfoInteger(ACCOUNT_LOGIN);
   bool demo=(AccountInfoInteger(ACCOUNT_TRADE_MODE)==ACCOUNT_TRADE_MODE_DEMO);
   bool expected=(server=="FBS-Demo");
   string payload=StringFormat(
      "{\"login\":%I64d,\"server\":\"%s\",\"company\":\"%s\",\"currency\":\"%s\",\"balance\":%.2f,\"equity\":%.2f,\"open_positions\":%d,\"is_demo\":%s,\"server_matches\":%s,\"terminal_connected\":%s,\"observed_at\":%I64d}",
      login,JsonEscape(server),JsonEscape(AccountInfoString(ACCOUNT_COMPANY)),
      JsonEscape(AccountInfoString(ACCOUNT_CURRENCY)),AccountInfoDouble(ACCOUNT_BALANCE),
      AccountInfoDouble(ACCOUNT_EQUITY),PositionsTotal(),demo?"true":"false",
      expected?"true":"false",TerminalInfoInteger(TERMINAL_CONNECTED)?"true":"false",TimeGMT());
   payload=StringSubstr(payload,0,StringLen(payload)-1)+StringFormat(",\"market_diagnostic\":{\"selected\":%d,\"valid\":%d,\"result\":%d,\"error\":%d,\"bytes\":%d,\"observed_at\":%I64d}}",g_market_selected,g_market_valid,g_market_result,g_market_error,g_market_bytes,g_market_diag_time);
   int exposure_count=0,pending=0;
   double stop_risk=0,open_volume=0,margin_used=0;
   bool exposure_ok=ReadFxExposure(exposure_count,stop_risk,open_volume,margin_used,pending);
   bool hedging=(AccountInfoInteger(ACCOUNT_MARGIN_MODE)==ACCOUNT_MARGIN_MODE_RETAIL_HEDGING);
   // Use a distinct snapshot count; ingest verifies it matches open_positions.
   payload=StringSubstr(payload,0,StringLen(payload)-1)+StringFormat(",\"execution_protocol\":2,\"hedging_supported\":%s,\"exposure_valid\":%s,\"exposure_count\":%d,\"pending_orders\":%d,\"open_stop_risk_usd\":%.8f,\"open_fxbot_volume\":%.8f,\"account_margin_used\":%.8f,\"exposure_observed_at\":%I64d}",
      hedging?"true":"false",exposure_ok?"true":"false",exposure_count,pending,
      exposure_ok?stop_risk:0.0,exposure_ok?open_volume:0.0,exposure_ok?margin_used:0.0,TimeGMT());
   payload=StringSubstr(payload,0,StringLen(payload)-1)+StringFormat(",\"ea_version\":\"%s\",\"protection_ready\":%s,\"stop_events\":%s}",FXBOT_VERSION,ProtectionReady()?"true":"false",StopEvents(login));
   PostJson("/mt5/heartbeat",payload);
}


bool IsSupportedFxSymbol(const string symbol)
{
   string supported[]={"EURUSD","GBPUSD","USDJPY","USDCHF","AUDUSD","NZDUSD","USDCAD","USDCNH","USDSEK"};
   for(int i=0;i<ArraySize(supported);i++) if(symbol==supported[i]) return true;
   return false;
}

// Only genuine broker bars are uploaded; no gap is filled with synthetic OHLC.
bool SendEurusdHistory(const int shift,const int requested,const int server_offset,datetime &oldest)
{
   MqlRates rates[];
   ArraySetAsSeries(rates,false);
   int copied=CopyRates("EURUSD",PERIOD_M5,shift,requested,rates);
   if(copied<=0) return false;
   string items="";
   int added=0;
   for(int j=0;j<copied && added<24;j++)
   {
      if(rates[j].time<=0 || rates[j].open<=0 || rates[j].high<=0 || rates[j].low<=0 || rates[j].close<=0) continue;
      long utc_open=(long)rates[j].time-server_offset;
      if(utc_open+300>TimeGMT()) continue;
      if(added>0) items+=",";
      items+=StringFormat(
         "{\"symbol\":\"EURUSD\",\"timeframe\":\"M5\",\"candle_open\":%I64d,\"open\":%.10f,\"high\":%.10f,\"low\":%.10f,\"close\":%.10f,\"tick_volume\":%I64d,\"spread_points\":%d}",
         utc_open,rates[j].open,rates[j].high,rates[j].low,rates[j].close,rates[j].tick_volume,(int)rates[j].spread);
      added++;
   }
   if(added<=0) return false;
   string payload=StringFormat(
      "{\"type\":\"candle_batch\",\"login\":%I64d,\"server\":\"FBS-Demo\",\"is_demo\":true,\"server_matches\":true,\"candles\":[%s]}",
      AccountInfoInteger(ACCOUNT_LOGIN),items);
   if(!PostJson("/mt5/candles",payload)) return false;
   oldest=rates[0].time;
   return true;
}

void SendCandleBatch()
{
   if(!IsExpectedDemo() || !TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   int server_offset=0;
   if(!GetBrokerUtcOffsetSeconds(server_offset)) return;

   // Always send fresh completed EURUSD candles BEFORE any old backfill.
   // Resend the latest 24 every cycle; rotate through the next 96 bars to
   // repair transient transmission gaps. Upserts remain idempotent.
   datetime oldest=0;
   if(!SendEurusdHistory(1,24,server_offset,oldest)) return;
   if(SendEurusdHistory(g_recent_repair_shift,24,server_offset,oldest))
   {
      g_recent_repair_shift+=24;
      if(g_recent_repair_shift>97) g_recent_repair_shift=25;
   }

   // Anchor historical progress in broker time rather than a moving bar index.
   int available=Bars("EURUSD",PERIOD_M5);
   if(available>0 && available<=121) g_eurusd_backfill_done=true;
   if(!g_eurusd_backfill_done && available>121)
   {
      int shift=121;
      if(g_eurusd_backfill_before>0)
      {
         int anchor=iBarShift("EURUSD",PERIOD_M5,g_eurusd_backfill_before,true);
         if(anchor<0) return; // history not ready; retry next cycle
         shift=anchor+1;
      }
      if(shift>=available) g_eurusd_backfill_done=true;
      else if(SendEurusdHistory(shift,24,server_offset,oldest))
         g_eurusd_backfill_before=oldest;
   }
   // Keep the existing read-only market-watch feed after the backfill.
   if(!g_eurusd_backfill_done) return;
   string items="";
   int added=0;
   int total=SymbolsTotal(true);
   for(int i=0;i<total && added<24;i++)
   {
      string symbol=SymbolName(i,true);
      if(symbol=="EURUSD" || !IsSupportedFxSymbol(symbol)) continue;
      MqlRates rates[];
      ArraySetAsSeries(rates,false);
      int copied=CopyRates(symbol,PERIOD_M5,1,2,rates);
      if(copied!=2) continue;
      for(int j=0;j<copied && added<24;j++)
      {
         if(rates[j].time<=0 || rates[j].open<=0 || rates[j].high<=0 || rates[j].low<=0 || rates[j].close<=0) continue;
         long utc_open=(long)rates[j].time-server_offset;
         if(utc_open+300>TimeGMT()) continue;
         if(added>0) items+=",";
         items+=StringFormat(
            "{\"symbol\":\"%s\",\"timeframe\":\"M5\",\"candle_open\":%I64d,\"open\":%.10f,\"high\":%.10f,\"low\":%.10f,\"close\":%.10f,\"tick_volume\":%I64d,\"spread_points\":%d}",
            JsonEscape(symbol),utc_open,rates[j].open,rates[j].high,rates[j].low,rates[j].close,rates[j].tick_volume,(int)rates[j].spread);
         added++;
      }
   }
   if(added==0) return;
   string payload=StringFormat(
      "{\"type\":\"candle_batch\",\"login\":%I64d,\"server\":\"FBS-Demo\",\"is_demo\":true,\"server_matches\":true,\"candles\":[%s]}",
      AccountInfoInteger(ACCOUNT_LOGIN),items);
   PostJson("/mt5/candles",payload);
}

void SendDealBatch()
{
   if(!IsExpectedDemo() || !TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   datetime now=TimeCurrent();
   if(!HistorySelect(now-86400*7,now)) return;
   int total=HistoryDealsTotal();
   if(total<=0) return;
   int start=(total>24?total-24:0);
   string items="";
   int added=0;
   for(int i=start;i<total;i++)
   {
      ulong ticket=HistoryDealGetTicket(i);
      if(ticket==0) continue;
      long type=HistoryDealGetInteger(ticket,DEAL_TYPE);
      if(type!=DEAL_TYPE_BUY && type!=DEAL_TYPE_SELL) continue;
      string symbol=HistoryDealGetString(ticket,DEAL_SYMBOL);
      if(!IsSupportedFxSymbol(symbol)) continue;
      long entry=HistoryDealGetInteger(ticket,DEAL_ENTRY);
      string entry_name="unknown";
      if(entry==DEAL_ENTRY_IN) entry_name="in";
      else if(entry==DEAL_ENTRY_OUT) entry_name="out";
      else if(entry==DEAL_ENTRY_INOUT) entry_name="inout";
      else if(entry==DEAL_ENTRY_OUT_BY) entry_name="out_by";
      double volume=HistoryDealGetDouble(ticket,DEAL_VOLUME);
      double price=HistoryDealGetDouble(ticket,DEAL_PRICE);
      long deal_time=HistoryDealGetInteger(ticket,DEAL_TIME);
      int deal_offset=0;
      if(!GetBrokerUtcOffsetSeconds(deal_offset)) return;
      long deal_time_utc=deal_time-(long)deal_offset;
      if(volume<=0 || price<=0 || deal_time_utc<=0) continue;
      if(added>0) items+=",";
      items+=StringFormat(
         "{\"deal_ticket\":\"%I64d\",\"order_ticket\":\"%I64u\",\"position_identifier\":\"%I64d\",\"symbol\":\"%s\",\"deal_type\":\"%s\",\"entry_type\":\"%s\",\"volume\":%.4f,\"price\":%.10f,\"profit\":%.8f,\"commission\":%.8f,\"swap\":%.8f,\"fee\":%.8f,\"deal_time\":%I64d}",
         (long)ticket,(long)HistoryDealGetInteger(ticket,DEAL_ORDER),(long)HistoryDealGetInteger(ticket,DEAL_POSITION_ID),JsonEscape(symbol),
         type==DEAL_TYPE_BUY?"buy":"sell",entry_name,volume,price,
         HistoryDealGetDouble(ticket,DEAL_PROFIT),HistoryDealGetDouble(ticket,DEAL_COMMISSION),
         HistoryDealGetDouble(ticket,DEAL_SWAP),HistoryDealGetDouble(ticket,DEAL_FEE),deal_time_utc);
      added++;
      if(added>=24) break;
   }
   if(added<=0) return;
   string payload=StringFormat(
      "{\"type\":\"deal_batch\",\"login\":%I64d,\"server\":\"FBS-Demo\",\"is_demo\":true,\"server_matches\":true,\"currency\":\"%s\",\"deals\":[%s]}",
      AccountInfoInteger(ACCOUNT_LOGIN),JsonEscape(AccountInfoString(ACCOUNT_CURRENCY)),items);
   PostJson("/mt5/deals",payload);
}

void SendMarketBatch()
{
   if(!IsExpectedDemo() || !TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   int total=SymbolsTotal(true);
   g_market_selected=total; g_market_valid=0; g_market_result=0; g_market_error=0; g_market_bytes=0; g_market_diag_time=TimeGMT();
   int count=MathMin(total,MathMax(1,MathMin(MaxSymbolsPerBatch,12)));
   int server_utc_offset_seconds=0;
   if(!GetBrokerUtcOffsetSeconds(server_utc_offset_seconds))
   {
      Print("FXBot market batch paused: broker UTC offset unavailable or invalid.");
      return;
   }
   string items="";
   int added=0;
   for(int i=0;i<total && added<count;i++)
   {
      string symbol=SymbolName(i,true);
      if(symbol=="") continue;
      MqlTick tick;
      if(!SymbolInfoTick(symbol,tick) || tick.bid<=0 || tick.ask<=0) continue;
      double point=SymbolInfoDouble(symbol,SYMBOL_POINT);
      double tick_size=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_SIZE);
      double tick_value=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_VALUE);
      double tick_value_profit=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_VALUE_PROFIT);
      double tick_value_loss=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_VALUE_LOSS);
      double vol_min=SymbolInfoDouble(symbol,SYMBOL_VOLUME_MIN);
      double vol_max=SymbolInfoDouble(symbol,SYMBOL_VOLUME_MAX);
      double vol_step=SymbolInfoDouble(symbol,SYMBOL_VOLUME_STEP);
      double contract=SymbolInfoDouble(symbol,SYMBOL_TRADE_CONTRACT_SIZE);
      double swap_long=SymbolInfoDouble(symbol,SYMBOL_SWAP_LONG);
      double swap_short=SymbolInfoDouble(symbol,SYMBOL_SWAP_SHORT);
      long swap_mode=SymbolInfoInteger(symbol,SYMBOL_SWAP_MODE);
      long swap_rollover_3days=SymbolInfoInteger(symbol,SYMBOL_SWAP_ROLLOVER3DAYS);
      double swap_sunday=SymbolInfoDouble(symbol,SYMBOL_SWAP_SUNDAY);
      double swap_monday=SymbolInfoDouble(symbol,SYMBOL_SWAP_MONDAY);
      double swap_tuesday=SymbolInfoDouble(symbol,SYMBOL_SWAP_TUESDAY);
      double swap_wednesday=SymbolInfoDouble(symbol,SYMBOL_SWAP_WEDNESDAY);
      double swap_thursday=SymbolInfoDouble(symbol,SYMBOL_SWAP_THURSDAY);
      double swap_friday=SymbolInfoDouble(symbol,SYMBOL_SWAP_FRIDAY);
      double swap_saturday=SymbolInfoDouble(symbol,SYMBOL_SWAP_SATURDAY);
      // SYMBOL_MARGIN_INITIAL may be zero even when the broker can calculate margin.
      // Use MT5's live margin calculator for both directions and keep the larger
      // per-lot requirement as the conservative server-side estimate.
      double margin_buy=0,margin_sell=0;
      bool margin_buy_ok=OrderCalcMargin(ORDER_TYPE_BUY,symbol,1.0,tick.ask,margin_buy);
      bool margin_sell_ok=OrderCalcMargin(ORDER_TYPE_SELL,symbol,1.0,tick.bid,margin_sell);
      double margin=(margin_buy_ok && margin_sell_ok)?MathMax(margin_buy,margin_sell):0;
      if(point<=0 || tick_size<=0 || tick_value<=0 || vol_min<=0 || vol_step<=0 || margin<=0) continue;
      long trade_mode=SymbolInfoInteger(symbol,SYMBOL_TRADE_MODE);
      if(added>0) items+=",";
      items+=StringFormat(
         "{\"symbol\":\"%s\",\"bid\":%.10f,\"ask\":%.10f,\"quote_time\":%I64d,\"point_size\":%.10f,\"digits\":%d,\"spread_points\":%.2f,\"tick_size\":%.10f,\"tick_value\":%.10f,\"tick_value_profit\":%.10f,\"tick_value_loss\":%.10f,\"contract_size\":%.4f,\"swap_long\":%.8f,\"swap_short\":%.8f,\"swap_mode\":%d,\"swap_rollover_3days\":%d,\"swap_sunday\":%.2f,\"swap_monday\":%.2f,\"swap_tuesday\":%.2f,\"swap_wednesday\":%.2f,\"swap_thursday\":%.2f,\"swap_friday\":%.2f,\"swap_saturday\":%.2f,\"volume_min\":%.4f,\"volume_max\":%.4f,\"volume_step\":%.4f,\"stops_level_points\":%d,\"trade_mode\":%d,\"margin_required\":%.4f}",
         JsonEscape(symbol),tick.bid,tick.ask,(long)tick.time-server_utc_offset_seconds,point,
         (int)SymbolInfoInteger(symbol,SYMBOL_DIGITS),(tick.ask-tick.bid)/point,
         tick_size,tick_value,tick_value_profit,tick_value_loss,contract,swap_long,swap_short,(int)swap_mode,(int)swap_rollover_3days,swap_sunday,swap_monday,swap_tuesday,swap_wednesday,swap_thursday,swap_friday,swap_saturday,vol_min,vol_max,vol_step,
         (int)SymbolInfoInteger(symbol,SYMBOL_TRADE_STOPS_LEVEL),(int)trade_mode,margin);
      added++;
   }
   g_market_valid=added;
   PrintFormat("FXBot market batch prepared: selected=%d valid=%d",total,added);
   if(added==0) return;
   string payload=StringFormat(
      "{\"type\":\"market_batch\",\"login\":%I64d,\"server\":\"FBS-Demo\",\"is_demo\":true,\"server_matches\":true,\"broker_utc_offset_seconds\":%d,\"symbols\":[%s]}",
      AccountInfoInteger(ACCOUNT_LOGIN),server_utc_offset_seconds,items);
   PostJson("/mt5/market",payload);
}


string JsonValue(const string json,const string key)
{
   string token="\""+key+"\"";
   int pos=StringFind(json,token);
   if(pos<0) return "";
   int colon=StringFind(json,":",pos+StringLen(token));
   if(colon<0) return "";
   int start=colon+1, length=StringLen(json);
   while(start<length && StringGetCharacter(json,start)<=32) start++;
   if(start>=length) return "";
   if(StringGetCharacter(json,start)==34)
   {
      start++;
      int end=start;
      while(end<length)
      {
         ushort ch=StringGetCharacter(json,end);
         if(ch==34 && (end==start || StringGetCharacter(json,end-1)!=92)) break;
         end++;
      }
      if(end>=length) return "";
      return StringSubstr(json,start,end-start);
   }
   int end=start;
   while(end<length)
   {
      ushort ch=StringGetCharacter(json,end);
      if(ch==44 || ch==125 || ch==93 || ch<=32) break;
      end++;
   }
   return StringSubstr(json,start,end-start);
}

void ReportExecution(const string order_id,const string claim_token,const string status,
                     const string broker_ticket,const double fill_price,
                     const double fill_volume,const string error)
{
   string payload=StringFormat(
      "{\"is_demo\":true,\"server\":\"FBS-Demo\",\"account_login\":\"%I64d\",\"order_id\":\"%s\",\"claim_token\":\"%s\",\"status\":\"%s\",\"broker_ticket\":\"%s\",\"fill_price\":%.10f,\"fill_volume\":%.4f,\"error\":\"%s\"}",
      AccountInfoInteger(ACCOUNT_LOGIN),JsonEscape(order_id),JsonEscape(claim_token),
      JsonEscape(status),JsonEscape(broker_ticket),fill_price,fill_volume,JsonEscape(error));
   PostJson("/mt5/execution-result",payload);
}

void RejectExecution(const string order_id,const string claim_token,const string reason)
{
   PrintFormat("FXBot demo order %s rejected by local guard: %s",order_id,reason);
   ReportExecution(order_id,claim_token,"rejected","",0,0,reason);
}

void ExecuteDemoCommand(const string response)
{
   string order_id=JsonValue(response,"order_id");
   string claim_token=JsonValue(response,"claim_token");
   string login=JsonValue(response,"account_login");
   string server=JsonValue(response,"server");
   string symbol=JsonValue(response,"symbol");
   string side=JsonValue(response,"side");
   string order_type=JsonValue(response,"order_type");
   string risk_currency=JsonValue(response,"risk_currency");
   string client_order_id=JsonValue(response,"client_order_id");
   double volume=StringToDouble(JsonValue(response,"volume"));
   double stop_loss=StringToDouble(JsonValue(response,"stop_loss"));
   double take_profit=StringToDouble(JsonValue(response,"take_profit"));
   double risk_budget=StringToDouble(JsonValue(response,"risk_budget"));
   double margin_budget=StringToDouble(JsonValue(response,"margin_budget"));
   double expires_epoch=StringToDouble(JsonValue(response,"expires_at_epoch"));

   if(order_id=="" || claim_token=="" || login!=IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)))
   {
      Print("FXBot ignored incomplete or mismatched demo execution command.");
      return;
   }
   if(!IsExpectedDemo() || server!="FBS-Demo" || !TerminalInfoInteger(TERMINAL_CONNECTED))
   {
      RejectExecution(order_id,claim_token,"FBS-Demo terminal identity or connection check failed");
      return;
   }
   if(expires_epoch<=0 || (double)TimeGMT()>expires_epoch)
   {
      RejectExecution(order_id,claim_token,"command_expired");
      return;
   }
   if(symbol!="EURUSD" || order_type!="market" || (side!="buy" && side!="sell"))
   {
      RejectExecution(order_id,claim_token,"unsupported_symbol_side_or_order_type");
      return;
   }
   if(risk_currency!=AccountInfoString(ACCOUNT_CURRENCY) || risk_budget<=0 || margin_budget<=0)
   {
      RejectExecution(order_id,claim_token,"risk_currency_or_budget_invalid");
      return;
   }
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED) ||
      !AccountInfoInteger(ACCOUNT_TRADE_ALLOWED))
   {
      RejectExecution(order_id,claim_token,"terminal_or_account_trading_disabled");
      return;
   }
   // Missing capability fields mean the older one-position protocol.
   bool portfolio=(JsonValue(response,"order_purpose")=="experiment" &&
                   JsonValue(response,"execution_protocol")=="2");
   int position_limit=(portfolio?(int)StringToInteger(JsonValue(response,"max_open_positions")):1);
   if(position_limit<1 || position_limit>5 ||
      (position_limit>1 && AccountInfoInteger(ACCOUNT_MARGIN_MODE)!=ACCOUNT_MARGIN_MODE_RETAIL_HEDGING))
   {
      RejectExecution(order_id,claim_token,"invalid_position_limit_or_netting_account");
      return;
   }
   if(PositionsTotal()>=position_limit || OrdersTotal()>0)
   {
      RejectExecution(order_id,claim_token,"maximum_positions_or_pending_order");
      return;
   }
   if(!SymbolSelect(symbol,true) || SymbolInfoInteger(symbol,SYMBOL_TRADE_MODE)!=SYMBOL_TRADE_MODE_FULL)
   {
      RejectExecution(order_id,claim_token,"symbol_not_available_for_full_trading");
      return;
   }

   MqlTick tick;
   if(!SymbolInfoTick(symbol,tick) || tick.bid<=0 || tick.ask<tick.bid)
   {
      RejectExecution(order_id,claim_token,"invalid_live_quote");
      return;
   }
   double point=SymbolInfoDouble(symbol,SYMBOL_POINT);
   if(point<=0)
   {
      RejectExecution(order_id,claim_token,"invalid_symbol_point");
      return;
   }
   double spread=(tick.ask-tick.bid)/point;
   if(spread>20)
   {
      RejectExecution(order_id,claim_token,"spread_above_20_points");
      return;
   }

   double volume_min=SymbolInfoDouble(symbol,SYMBOL_VOLUME_MIN);
   double volume_max=SymbolInfoDouble(symbol,SYMBOL_VOLUME_MAX);
   double volume_step=SymbolInfoDouble(symbol,SYMBOL_VOLUME_STEP);
   if(volume<=0 || volume<volume_min || volume>volume_max || volume_step<=0 ||
      MathAbs(volume/volume_step-MathRound(volume/volume_step))>0.000001)
   {
      RejectExecution(order_id,claim_token,"volume_outside_broker_limits");
      return;
   }

   double entry=(side=="buy"?tick.ask:tick.bid);
   long stops_level=SymbolInfoInteger(symbol,SYMBOL_TRADE_STOPS_LEVEL);
   double min_distance=(double)stops_level*point;
   if(side=="buy")
   {
      if(!(stop_loss<entry && take_profit>entry) ||
         entry-stop_loss<min_distance || take_profit-entry<min_distance)
      {
         RejectExecution(order_id,claim_token,"invalid_buy_stop_or_target_distance");
         return;
      }
   }
   else
   {
      if(!(take_profit<entry && stop_loss>entry) ||
         stop_loss-entry<min_distance || entry-take_profit<min_distance)
      {
         RejectExecution(order_id,claim_token,"invalid_sell_stop_or_target_distance");
         return;
      }
   }

   ENUM_ORDER_TYPE order_kind=(side=="buy"?ORDER_TYPE_BUY:ORDER_TYPE_SELL);
   // Reserve the full 10-point allowed execution deviation in the local loss estimate.
   double risk_entry=entry+(side=="buy"?10.0:-10.0)*point;
   double estimated_profit=0;
   if(!OrderCalcProfit(order_kind,symbol,volume,risk_entry,stop_loss,estimated_profit) ||
      MathAbs(estimated_profit)>risk_budget+0.0001)
   {
      RejectExecution(order_id,claim_token,"local_stop_loss_risk_exceeds_server_budget");
      return;
   }
   double required_margin=0;
   if(!OrderCalcMargin(order_kind,symbol,volume,risk_entry,required_margin) ||
      required_margin>AccountInfoDouble(ACCOUNT_MARGIN_FREE) ||
      required_margin>margin_budget)
   {
      RejectExecution(order_id,claim_token,"margin_exceeds_free_margin_or_allocation");
      return;
   }

   if(portfolio)
   {
      int existing_count=0,pending=0;
      double existing_risk=0,existing_volume=0,used_margin=0;
      double risk_cap=StringToDouble(JsonValue(response,"portfolio_risk_budget"));
      double per_trade_cap=StringToDouble(JsonValue(response,"per_trade_total_budget"));
      double allocation=StringToDouble(JsonValue(response,"portfolio_margin_limit"));
      double baseline=StringToDouble(JsonValue(response,"day_start_equity"));
      double daily_budget=StringToDouble(JsonValue(response,"daily_loss_limit_usd"));
      double open_cost=StringToDouble(JsonValue(response,"open_cost_per_lot"));
      double new_cost=StringToDouble(JsonValue(response,"new_cost_per_lot"));
      double commission=StringToDouble(JsonValue(response,"commission_per_lot"));
      double slippage=StringToDouble(JsonValue(response,"slippage_points_per_side"));
      if(risk_cap<=0 || per_trade_cap<=0 || allocation<=0 || baseline<=0 || daily_budget<=0 ||
         JsonValue(response,"open_cost_per_lot")=="" || JsonValue(response,"new_cost_per_lot")=="" ||
         JsonValue(response,"commission_per_lot")=="" || JsonValue(response,"slippage_points_per_side")=="" ||
         open_cost<0 || new_cost<0 || commission<0 || slippage<0 ||
         !ReadFxExposure(existing_count,existing_risk,existing_volume,used_margin,pending) ||
         existing_count>=position_limit || pending!=0)
      {
         RejectExecution(order_id,claim_token,"local_portfolio_exposure_unavailable");
         return;
      }
      // Reprice additional costs at current broker tick loss and spread;
      // use at least the server allowance, even if the spread narrowed.
      double tick_size=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_SIZE);
      double tick_value=SymbolInfoDouble(symbol,SYMBOL_TRADE_TICK_VALUE_LOSS);
      if(tick_size<=0 || tick_value<=0 || !MathIsValidNumber(tick_value))
      {
         RejectExecution(order_id,claim_token,"local_portfolio_cost_unavailable");
         return;
      }
      open_cost=MathMax(open_cost,(spread+MathMax(0.0,slippage-10.0))*point/tick_size*tick_value+commission);
      new_cost=MathMax(new_cost,(spread+slippage+MathMax(0.0,slippage-10.0))*point/tick_size*tick_value+commission);
      double new_risk=MathAbs(estimated_profit)+volume*new_cost;
      double local_remaining=daily_budget-MathMax(0.0,baseline-AccountInfoDouble(ACCOUNT_EQUITY));
      double combined_risk=existing_risk+existing_volume*open_cost+new_risk;
      if(!MathIsValidNumber(combined_risk) || new_risk>per_trade_cap+0.000001 ||
         combined_risk>MathMin(risk_cap,local_remaining)+0.000001 ||
         used_margin+required_margin>allocation ||
         PositionsTotal()!=existing_count || OrdersTotal()!=0)
      {
         RejectExecution(order_id,claim_token,"local_portfolio_risk_or_margin_exceeded");
         return;
      }
   }

   string comment="FXB"+StringSubstr(client_order_id,0,24);
   g_trade.SetTypeFillingBySymbol(symbol);
   bool sent=false;
   if(side=="buy") sent=g_trade.Buy(volume,symbol,0.0,stop_loss,take_profit,comment);
   else sent=g_trade.Sell(volume,symbol,0.0,stop_loss,take_profit,comment);

   uint retcode=g_trade.ResultRetcode();
   string broker_ticket=StringFormat("%I64u",g_trade.ResultOrder());
   if(sent && retcode==TRADE_RETCODE_PLACED)
   {
      if(g_trade.ResultOrder()==0)
         ReportExecution(order_id,claim_token,"failed","",0,0,
                         "Broker acknowledged order without a ticket; manual reconciliation required");
      else
         ReportExecution(order_id,claim_token,"submitted",broker_ticket,0,0,"");
      return;
   }
   if(!sent || (retcode!=TRADE_RETCODE_DONE && retcode!=TRADE_RETCODE_DONE_PARTIAL))
   {
      RejectExecution(order_id,claim_token,g_trade.ResultRetcodeDescription());
      return;
   }

   string result_status=(retcode==TRADE_RETCODE_DONE_PARTIAL?"partially_filled":"filled");
   double fill_price=g_trade.ResultPrice();
   double fill_volume=g_trade.ResultVolume();
   if(fill_price<=0 || fill_volume<=0)
   {
      ReportExecution(order_id,claim_token,"failed",broker_ticket,0,0,
                      "Broker accepted order but returned incomplete fill details; manual reconciliation required");
      return;
   }
   PrintFormat("FXBot FBS-Demo order submitted: %s %s %.2f lots, ticket=%s",
               side,symbol,fill_volume,broker_ticket);
   ReportExecution(order_id,claim_token,result_status,broker_ticket,fill_price,fill_volume,"");
}

void PollExecutionCommand()
{
   if(!IsExpectedDemo() || !TerminalInfoInteger(TERMINAL_CONNECTED)) return;
   char data[],result[];
   string result_headers;
   ArrayResize(data,0);
   ResetLastError();
   int code=WebRequest("GET",BridgeBaseUrl+"/mt5/commands","Connection: close\r\n",7000,
                       data,result,result_headers);
   if(code<200 || code>=300)
   {
      if(code!=409 && code!=503)
         PrintFormat("FXBot demo command poll failed: HTTP=%d error=%d",code,GetLastError());
      return;
   }
   string response=CharArrayToString(result,0,-1,CP_UTF8);
   if(response=="" || StringFind(response,"\"command\":null")>=0) return;
   ExecuteDemoCommand(response);
}
