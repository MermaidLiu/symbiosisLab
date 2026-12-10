#!/usr/bin/env node
// Run only while all application processes using the target database are stopped.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const target = process.argv[2];
const confirmation = process.argv[3];
if (!target || !path.isAbsolute(target) || confirmation !== '--confirm-clear-animal-data') {
  console.error('用法：node clear-animal-test-data.cjs /绝对路径/data/db.json --confirm-clear-animal-data');
  console.error('执行前必须停止所有读写该数据库的应用进程，并核实线上版本包含清理后防止示例鼠重建的修复（提交 d35074b 或后续版本）。');
  process.exit(2);
}
const dbPath = fs.realpathSync(target);
if (path.basename(dbPath) !== 'db.json' || !fs.statSync(dbPath).isFile()) throw new Error('目标必须是已存在的 db.json 文件');
const raw = fs.readFileSync(dbPath, 'utf8');
const db = JSON.parse(raw);
for (const key of ['users','instruments','bookings','managedAnimals','cages','applications','notifications','animalOpTasks','experimentOperations','animalLifecycleTraces','animalDayActivities','retiredAnimalIds','animals','logs']) {
  if (!Array.isArray(db[key])) throw new Error(`数据结构不匹配：${key} 不是数组；未做任何修改`);
}
const backup = `${dbPath}.animal-backup-${new Date().toISOString().replace(/[:.]/g,'-')}-${crypto.randomBytes(4).toString('hex')}`;
fs.writeFileSync(backup, raw, { flag:'wx', mode:0o600 });
if (fs.readFileSync(backup, 'utf8') !== raw) throw new Error('备份校验失败，未修改数据');
const count = db.managedAnimals.length;
const appIds = new Set(db.applications.map(item => item.id));
db.notifications = db.notifications.filter(n => !n.animalId && !n.animalTaskId && !n.operationId && !(n.applicationId && appIds.has(n.applicationId)) && !['animal_task','animal_task_receipt','animal_death','experiment_operation'].includes(n.kind || ''));
for (const key of ['managedAnimals','animals','animalOpTasks','experimentOperations','animalLifecycleTraces','animalDayActivities','retiredAnimalIds','applications']) db[key] = [];
db.cages = db.cages.map(c => ({ ...c, occupied:0, status:'vacant' }));
db.animalDataClearedAt = new Date().toISOString();
db.logs.unshift({id:`log-cleanup-${crypto.randomBytes(8).toString('hex')}`,userId:'server-admin',userName:'服务器管理员',action:'clear_animal_data',entityType:'animal',details:`一次性清理 ${count} 只小鼠及相关记录，备份：${path.basename(backup)}`,timestamp:new Date().toISOString()});
const temp = `${dbPath}.animal-cleanup-${crypto.randomBytes(8).toString('hex')}.tmp`;
const stat = fs.statSync(dbPath);
fs.writeFileSync(temp, JSON.stringify(db, null, 2), { flag:'wx', mode:stat.mode & 0o777 });
JSON.parse(fs.readFileSync(temp,'utf8'));
fs.renameSync(temp, dbPath);
console.log(`已清理 ${count} 只小鼠及关联任务、动物申请、追溯与占用编号。`);
console.log(`完整备份：${backup}`);
console.log('账号、仪器、预约及笼位结构已保留；请启动服务后核对。');
