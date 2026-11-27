# 跨城引客奖励的行程归属与退款核查

演练由旅行社、公用活动运营方及旅宿方各自提供合成旅程代号。金额单位为分，参加者只用匿名稳定代号。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- visit VI-6
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
