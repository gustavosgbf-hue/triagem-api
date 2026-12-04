// Ambiente de Testes do painel (ver modo-teste.js). Carregado logo após acesso-preload
// para que as rotas com ID negativo sejam atendidas antes de qualquer rota real.
import express from "express";
import pg from "pg";
import { criarModoTeste } from "./modo-teste.js";

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 3 });
const modoTeste = criarModoTeste({ pool });
// Schema criado sob demanda (primeiro uso) para não disputar locks com o DDL de inicialização dos outros módulos.

const originalInit = express.application.init;
express.application.init = function modoTesteInit(...args) {
  const result = originalInit.apply(this, args);
  modoTeste.instalar(this);
  return result;
};

console.log("[MODO-TESTE] Ambiente de Testes isolado instalado (IDs negativos, tabelas modo_teste_*).");
