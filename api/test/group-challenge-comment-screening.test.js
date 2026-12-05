import assert from 'node:assert/strict';
import { test } from 'node:test';
import { screenComment } from '../challenges/comment-screening.js';

test('classifica contato estruturado ou CPF com dígitos verificáveis', () => {
  for (const comment of [
    'Meu e-mail é treino.teste+grupo@example.invalid.',
    'Contato: teste＠example．invalid',
    'Celular: (11) 90000-0000.',
    'Podem salvar: +5511900000000.',
    'WhatsApp: 90000-0000',
    'Meu CPF: 123.456.789-09.',
    'CPF 12345678909',
  ]) assert.equal(screenComment(comment), 'privacy');
  // A segunda avaliação deve produzir o mesmo resultado mesmo quando o padrão interno usa matchAll.
  assert.equal(screenComment('CPF 12345678909'), 'privacy');
  assert.equal(screenComment('Vou te matar. Meu contato é teste@example.invalid.'), 'privacy');
});

test('classifica ameaças e insultos direcionados após normalização Unicode', () => {
  assert.equal(screenComment('Ｖｏｃê\u00A0 é um imbe\u200Bcil.'), 'abuse');
  assert.equal(screenComment('Vou te matar quando sair daí.'), 'abuse');
  assert.equal(screenComment('Vou quebrar sua cara.'), 'abuse');
  assert.equal(screenComment('Você é uma inútil.'), 'abuse');
});

test('classifica pedidos ou oferta explícita e solicitação de alta confiança', () => {
  assert.equal(screenComment('Me manda um nude.'), 'explicit');
  assert.equal(screenComment('Oi! Vendo conteúdo pornográfico.'), 'explicit');
  assert.equal(screenComment('Quero transar com você.'), 'explicit');
  assert.equal(screenComment('Faça um Pix e ganhe o dobro.'), 'spam');
  assert.equal(screenComment('Invista agora e tenha retorno garantido.'), 'spam');
  assert.equal(screenComment('Compre seguidores agora por aqui.'), 'spam');
  assert.equal(screenComment('https://example.invalid/a https://example.invalid/a https://example.invalid/a!'), 'spam');
});

test('mantém treino, incentivos e menções comuns fora da revisão automática', () => {
  for (const comment of [
    'Boa estreia! 3×12 no supino com 52,5 kg.',
    'Peso de hoje: 78,1 kg. Ritmo: 06:10/km. Frequência: 145 bpm.',
    'Hoje vou matar a última série de agachamento!',
    'Você é um monstro no terra. Esse treino ficou foda!',
    'Aquele meme vai te matar de rir.',
    'Vou te matar de rir com a história desse treino.',
    'Bora trabalhar o peitoral e os glúteos na próxima aula.',
    'Sexo feminino, categoria iniciante.',
    'Não mande nudes aqui.',
    'Falei com o grupo no WhatsApp. Nos vemos às 19h.',
    'Valeu, @bia, pela dica de mobilidade!',
    'Meta no app: 90000 passos até o fim do mês.',
    'CPF 12345678900',
    'CPF 00000000000',
    'Não caiam no golpe do Pix em dobro.',
    'Achei uma boa demonstração: https://example.invalid/agachamento',
    'Fontes: https://example.invalid/1 https://example.invalid/2 https://example.invalid/3',
    '', '   ', null, undefined, 42,
  ]) assert.equal(screenComment(comment), null, String(comment));
});
