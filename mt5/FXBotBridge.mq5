#property strict
#property version   "0.1.0"
#property description "FXBot read-only MT5 demo account heartbeat. Does not place or modify trades."

input string BridgeUrl = "http://127.0.0.1:8788/mt5/heartbeat";
input int HeartbeatSeconds = 15;

string JsonEscape(const string value)
{
   string out=value;
   StringReplace(out,"\\","\\\\");
   StringReplace(out,"\"","\\\"");
   StringReplace(out,"\r"," ");
   StringReplace(out,"\n"," ");
   return out;
}

int OnInit()
{
   if(!EventSetTimer(MathMax(5,HeartbeatSeconds)))
      return INIT_FAILED;
   Print("FXBot Bridge started in READ-ONLY mode. No trading functions are called.");
   SendHeartbeat();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   SendHeartbeat();
}

void SendHeartbeat()
{
   string server=AccountInfoString(ACCOUNT_SERVER);
   long login=AccountInfoInteger(ACCOUNT_LOGIN);
   ENUM_ACCOUNT_TRADE_MODE trade_mode=(ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE);
   bool demo=(trade_mode==ACCOUNT_TRADE_MODE_DEMO);
   bool expected_server=(server=="FBS-Demo");
   string currency=AccountInfoString(ACCOUNT_CURRENCY);
   string company=AccountInfoString(ACCOUNT_COMPANY);
   double balance=AccountInfoDouble(ACCOUNT_BALANCE);
   double equity=AccountInfoDouble(ACCOUNT_EQUITY);
   int positions=PositionsTotal();

   string payload=StringFormat(
      "{\"login\":%I64d,\"server\":\"%s\",\"company\":\"%s\",\"currency\":\"%s\",\"balance\":%.2f,\"equity\":%.2f,\"open_positions\":%d,\"is_demo\":%s,\"server_matches\":%s,\"terminal_connected\":%s,\"observed_at\":%I64d}",
      login,JsonEscape(server),JsonEscape(company),JsonEscape(currency),balance,equity,positions,
      demo?"true":"false",expected_server?"true":"false",
      TerminalInfoInteger(TERMINAL_CONNECTED)?"true":"false",TimeGMT()
   );

   char data[],result[];
   string result_headers;
   StringToCharArray(payload,data,0,WHOLE_ARRAY,CP_UTF8);
   ArrayResize(data,ArraySize(data)-1);
   string headers="Content-Type: application/json\r\n";
   ResetLastError();
   int code=WebRequest("POST",BridgeUrl,headers,5000,data,result,result_headers);
   if(code==-1)
      PrintFormat("FXBot Bridge heartbeat failed. WebRequest error=%d. Allowlist %s in MT5 Options > Expert Advisors.",GetLastError(),BridgeUrl);
   else if(code<200 || code>=300)
      PrintFormat("FXBot Bridge returned HTTP %d: %s",code,CharArrayToString(result));
   else
      PrintFormat("FXBot Bridge heartbeat sent. server=%s demo=%s positions=%d",server,demo?"yes":"no",positions);
}
