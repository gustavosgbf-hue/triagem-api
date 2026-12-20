// Preload: instala o vídeo Daily do Ambiente de Testes (ver video-teste.js).
import express from "express";
import { criarRotasVideoTeste } from "./video-teste.js";

const rotas = criarRotasVideoTeste();
const originalInit = express.application.init;
express.application.init = function videoTesteInit(...args) {
  const r = originalInit.apply(this, args);
  try { rotas.instalar(this); } catch (e) { console.error("[VIDEO-TESTE] falha ao instalar:", e.message); }
  return r;
};
console.log(`[VIDEO-TESTE] Vídeo Daily do Ambiente de Testes instalado (${process.env.DAILY_API_KEY ? "configurado" : "sem DAILY_API_KEY"}).`);
