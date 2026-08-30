const express = require('express');
const cors = require('cors');
const { Sender } = require('sacn');
const XLSX = require('xlsx');
const fs = require('fs');

const app = express();
const port = 5050;
app.use(express.json());
app.use(cors());

const senders = {};
const intervalos = {};
const CAMINHO_EXCEL = './presets.xlsx';

function getSender(universe) {
    if (!senders[universe]) {
        const sender = new Sender({ universe, reuseAddr: true });
        sender.on('error', (err) => {
            console.error(`Erro no sender do universo ${universe}:`, err);
        });
        senders[universe] = sender;
    }
    return senders[universe];
}

function lerPreset(nomeDoPreset) {
    if (!fs.existsSync(CAMINHO_EXCEL)) {
        console.error('Ficheiro Excel não encontrado!');
        return [];
    }

    const workbook = XLSX.readFile(CAMINHO_EXCEL);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const dados = XLSX.utils.sheet_to_json(sheet);

    const comandos = [];

    dados.forEach((linha) => {
        const universo = parseInt(linha['Universo']);
        const canal = parseInt(linha['Channel']);
        const valor = parseFloat(linha[nomeDoPreset]);

        if (!isNaN(universo) && !isNaN(canal) && !isNaN(valor)) {
            comandos.push({
                universo,
                canal,
                valor: Math.round(valor * 0.3921) // conversão como no código original
            });
        }
    });

    return comandos;
}

app.post('/preset', (req, res) => {
    const { nome, prioridade = 100, ativo = true } = req.body;
    const comandos = lerPreset(nome);

    if (!comandos.length) {
        return res.status(404).json({ erro: `Preset "${nome}" não encontrado ou vazio.` });
    }

    const universos = {};

    for (const comando of comandos) {
        const universoNum = parseInt(comando.universo, 10);
        const canalNum = parseInt(comando.canal, 10);
        const valorNum = parseInt(comando.valor, 10);

        if (!universos[universoNum]) {
            universos[universoNum] = new Array(512).fill(0);
        }

        if (canalNum >= 1 && canalNum <= 512 && valorNum >= 0 && valorNum <= 255) {
            universos[universoNum][canalNum - 0] = valorNum;
            console.log(`Universo ${universoNum} | Canal ${canalNum} → Valor ${valorNum}`);
        }
    }

    for (const universoStr in universos) {
        const universo = parseInt(universoStr, 10);
        const dmx = universos[universo];
        const sender = getSender(universo);
        sender.priority = prioridade;

        if (ativo) {
            clearInterval(intervalos[universo]);
            intervalos[universo] = setInterval(() => {
                sender.send({ universe: universo, payload: dmx });
            }, 100);
            console.log(`▶️ Envio ativo para universo ${universo}`, dmx.slice(0, 10));
        } else {
            clearInterval(intervalos[universo]);
            sender.send({ universe: universo, payload: new Array(512).fill(0) });
            console.log(`⏹️ Envio desligado para universo ${universo}`);
        }
    }

    res.json({ status: 'ok', ativo, universos: Object.keys(universos), comandos });
});

app.listen(port, () => {
    console.log(`Servidor sACN pronto em http://localhost:${port}`);
});
