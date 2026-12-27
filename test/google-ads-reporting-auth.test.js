import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createGoogleAdsReportingTokenProvider, googleAdsReportingMissing, googleAdsReportingConfig, REPORTING_CREDENTIAL } from "../google-ads-reporting-auth.js";
const cred = JSON.stringify({type:"service_account", client_email:"reports@fixture.iam.gserviceaccount.com", private_key:"-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----"});

test("legacy reporting without dedicated secret still works", async () => {
  assert.equal(await createGoogleAdsReportingTokenProvider({env:{}, fallback:async()=>"legacy"})(), "legacy");
});
test("dedicated client handles recurring tokens without refresh-token dependency", async () => {
  let creations=0, calls=0;
  const provider=createGoogleAdsReportingTokenProvider({env:{[REPORTING_CREDENTIAL]:cred},fallback:()=>{throw Error("forbidden")},createClient:opts=>{
    creations++;
    assert.deepEqual(opts.scopes,["https://www.googleapis.com/auth/adwords"]);
    assert.equal(opts.email,"reports@fixture.iam.gserviceaccount.com");
    return {getAccessToken:async()=>({token:"fake"+(++calls)})};
  }});
  assert.equal(await provider(),"fake1");
  assert.equal(await provider(),"fake2");
  assert.equal(creations,1);
});
test("invalid or failing credential cannot fall back or reveal secret", async () => {
  const fallback=()=>{throw new Error("legacy_called")};
  await assert.rejects(createGoogleAdsReportingTokenProvider({env:{[REPORTING_CREDENTIAL]:"bad-json-secret"},fallback})(), /^Error: google_ads_reporting_service_account_invalid$/);
  await assert.rejects(createGoogleAdsReportingTokenProvider({env:{[REPORTING_CREDENTIAL]:cred},fallback,createClient:()=>({getAccessToken:async()=>{throw Error("secret marker")}})})(), /^Error: google_ads_reporting_service_account_auth_failed$/);
});
test("readiness no longer requires personal OAuth for reports", () => {
  const env={GOOGLE_ADS_CUSTOMER_ID:"123",[REPORTING_CREDENTIAL]:cred};
  assert.deepEqual(googleAdsReportingMissing(env),[]);
  assert.deepEqual(googleAdsReportingMissing({...env,[REPORTING_CREDENTIAL]:""}),[REPORTING_CREDENTIAL]);
  assert.deepEqual(googleAdsReportingMissing({...env,[REPORTING_CREDENTIAL]:"",GOOGLE_ADS_REFRESH_TOKEN:"legacy"}),[]);
});
test("reporting v26 independent of retired developer-token and legacy version", () => {
  const env={GOOGLE_ADS_CUSTOMER_ID:"151-942-0678",GOOGLE_ADS_API_VERSION:"v22",GOOGLE_ADS_LOGIN_CUSTOMER_ID:"999",[REPORTING_CREDENTIAL]:cred};
  assert.deepEqual(googleAdsReportingConfig(env),{customerId:"1519420678",loginCustomerId:"",apiVersion:"v26"});
  assert.equal(googleAdsReportingConfig({...env,GOOGLE_ADS_REPORTING_LOGIN_CUSTOMER_ID:"888"}).loginCustomerId,"888");
  assert.throws(()=>googleAdsReportingConfig({...env,GOOGLE_ADS_REPORTING_API_VERSION:"oops"}),/api_version_invalid/);
});
test("only the four read functions use reporting identity; mutations and imports do not", () => {
  const source=fs.readFileSync(new URL("../server.js",import.meta.url),"utf8");
  assert.equal((source.match(/await obterGoogleAdsReportingAccessToken\(\)/g)||[]).length,4);
  for (const name of ["consultarGoogleAdsGaql","listarCampanhasGoogleAdsAdmin","metricasDiariasGoogleAdsAdmin","listarAdsGoogleAdsAdmin"]) {
    const part=source.slice(source.indexOf("async function "+name+"("));
    assert.match(part.slice(0,part.indexOf("\n}")), /await obterGoogleAdsReportingAccessToken\(\)/);
  }
  for(const name of ["criarResponsiveSearchAdGoogleAdsAdmin","atualizarCampanhaGoogleAdsAdmin","enviarConversaoOfflineGoogleAds"]){
    const part=source.slice(source.indexOf("async function "+name+"("));
    assert.doesNotMatch(part.slice(0,part.indexOf("\n}")), /obterGoogleAdsReportingAccessToken/);
    assert.match(part.slice(0,part.indexOf("\n}")), /await obterGoogleAdsAccessToken\(\)/);
  }
});
