const express = require('express');
const cors = require('cors');
const { Sender } = require('sacn');

const app = express();
const port = 5050;

app.use(express.json());
app.use(cors());

const senders = {};
const intervalos = {};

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

app.post('/sacn', (req, res) => {
    const { comandos, prioridade, ativo } = req.body;
    const universos = {};

    for (const comando of comandos) {
        const universoNum = parseInt(comando.universo, 10);
        const canalNum = parseInt(comando.canal, 10);
        
        const valorNum = parseInt(comando.valor, 10) * 0.3921;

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
            sender.send({
                universe: universo,
                payload: new Array(512).fill(0)
            });
            console.log(`⏹️ Envio desligado para universo ${universo}`);
        }
    }

    res.json({ status: 'ok', ativo, universos: Object.keys(universos) });
});

app.listen(port, () => {
    console.log(`Servidor sACN pronto em http://localhost:${port}`);
});
