import { HOUSING_TYPES, housingError } from "@/lib/animals/housing";
import { NextRequest } from "next/server";
import { requireActiveUser, jsonError, jsonOk } from "@/server/auth";
import { getStore, mutateStore } from "@/server/store";
import { canManageAnimals, canReceiveAnimalOps } from "@/lib/roles";
import { isCageNumber, buildCageLayout } from "@/lib/animals/cage-grid";
import { appendLifecycleTrace, openOperationForAnimal } from "@/server/animal-lifecycle";
import { appendAuditLog } from "@/server/audit";
import { cageChangeRecipientIds, pushNotificationToUsers } from "@/server/notify";
import { ManagedAnimal } from "@/types/animal-management";

export async function GET() {
  const auth = await requireActiveUser();
  if ("error" in auth) return auth.error;
  const s = getStore();
  const manager = canManageAnimals(auth.user.roles);
  // 笼位用于协作和录入：所有已登录成员均需看到全局占用情况，权限只限制编辑/派发。
  return jsonOk({ pendingExitAnimalIds:(s.animalOpTasks||[]).filter(t=>t.opType==="euthanasia"&&t.status==="scheduled").flatMap(t=>t.animalIds), activeTasks:(s.animalOpTasks||[]).filter(t=>t.status==="scheduled"), cages: s.cages, layout: buildCageLayout(s.cages), animals: s.managedAnimals, owners: s.users.map(u => ({ id: u.id, name: u.name, email: u.email })) });
}

export async function POST(req: NextRequest) {
  const auth = await requireActiveUser();
  if ("error" in auth) return auth.error;
  const user = auth.user;
  const manager = canManageAnimals(user.roles);
  const b = await req.json().catch(() => ({}));
  const action = String(b.action || "");
  const id = String(b.id || "").trim();
  const number = String(b.cageNumber || "").trim().toUpperCase();
  const reason = String(b.reason || "").trim().slice(0, 200);
  if (action === "transfer_batch") {
    const ids = Array.isArray(b.animalIds) ? [...new Set<string>(b.animalIds.map((x: unknown)=>String(x).trim()).filter(Boolean))] : [];
    if (!ids.length || !isCageNumber(number) || !reason) return jsonError("invalid_body",400);
    let failure=""; let moved=0;
    await mutateStore(s=>{
      const selected=ids.map(id=>s.managedAnimals.find(a=>a.id===id));
      if(selected.some(a=>!a || a.exitedAt || a.deathAt || a.status==="deceased")){failure="animal_exited";return;}
      const mice=selected as ManagedAnimal[];
      if(mice.some(a=>!manager&&!canReceiveAnimalOps(user.roles)&&a.claimantUserId!==user.id)){failure="forbidden";return;}
      const targetRack=buildCageLayout(s.cages).find(r=>r.rows.some(row=>row.cells.some(c=>c.number===number)));
      const target=targetRack?.rows.flatMap(row=>row.cells).find(c=>c.number===number);
      if(!targetRack||!target){failure="invalid_cage";return;}
      const sourceIds=new Set(ids);
      let cage=s.cages.find(c=>c.id===target.cageId);
      const residents=s.managedAnimals.filter(a=>!sourceIds.has(a.id)&&!a.exitedAt&&!a.deathAt&&a.status!=="deceased"&&((!!cage&&a.cageId===cage.id)||a.cageLocation===number));
      const capacityError=housingError([...residents,...mice]);if(capacityError){failure=capacityError;return;}
      if(!cage){cage={id:"c-"+number.toLowerCase(),number,rack:targetRack.rack,strain:mice[0].strain,cageType:"standard",capacity:5,occupied:0,status:"vacant"};s.cages.push(cage);}
      const now=new Date().toISOString();
      for(const animal of mice){const from=animal.cageLocation;if(from===number)continue;animal.cageId=cage.id;animal.cageLocation=number;moved++;const details=`转移笼位：${animal.displayName||animal.id}，${from} → ${number}；原因：${reason}`;appendLifecycleTrace(s,{animalId:animal.id,timestamp:now,action:"cage_transfer",userId:user.id,userName:user.name,details});const recipients=cageChangeRecipientIds(s,animal.claimantUserId);pushNotificationToUsers(s,[...new Set(recipients)],{title:"笼位变动",titleEn:"Cage change",message:`${user.name}：${details}`,messageEn:`${animal.id}: transferred`,link:"/animals/managed",animalId:animal.id});}
      for(const c of s.cages)c.occupied=s.managedAnimals.filter(a=>a.cageId===c.id&&!a.exitedAt&&!a.deathAt&&a.status!=="deceased").length;
    });
    if(failure)return jsonError(failure,failure==="forbidden"?403:409);
    await appendAuditLog({userId:user.id,userName:user.name,action:"cage_transfer",entityType:"animal",details:`批量转移 ${moved} 只至 ${number}；原因：${reason}`,entityId:ids.join(",")});
    return jsonOk({moved});
  }
  if (!["enroll", "transfer", "exit", "notes", "surgery", "edit"].includes(action) || !id) return jsonError("invalid_body", 400);
  if ((action === "enroll" || action === "transfer") && !isCageNumber(number)) return jsonError("invalid_cage", 400);
  if ((action === "transfer" || action === "exit") && !reason) return jsonError("reason_required", 400);
  let error = "";
  let result: ManagedAnimal | undefined;
  let enrolled: ManagedAnimal[] = [];
  let auditDetails = "";
  await mutateStore(s => {
    const now = new Date().toISOString();
    let animal = s.managedAnimals.find(a => a.id === id);
    if (action === "enroll") {
      if(b.housingType!==undefined && !HOUSING_TYPES.includes(b.housingType)){error="invalid_body";return;}
      if(b.ageWeeks!==undefined && (!Number.isFinite(Number(b.ageWeeks))||Number(b.ageWeeks)<0||Number(b.ageWeeks)>200)){error="invalid_body";return;}
      if(b.ageDays!==undefined && (!Number.isInteger(Number(b.ageDays))||Number(b.ageDays)<0||Number(b.ageDays)>1400)){error="invalid_body";return;}
      if(b.entryType && !["electrode","electrode_young","immune_surgery","blank","other"].includes(b.entryType)){error="invalid_body";return;}
      if(b.entryType==="other"&&!String(b.entryTypeOther||"").trim()){error="entry_type_other_required";return;}
      const qrCode = String(b.qrCode || "").trim();
      const allowRepeatedBlankName = String(b.entryType || "blank") === "blank";
      const quantity = Math.floor(Number(b.quantity ?? 1));
      if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(id) || (!allowRepeatedBlankName && !qrCode) || qrCode.length > 2048 || !b.strain || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.entryDate)) || Number.isNaN(Date.parse(b.entryDate)) || !Number.isInteger(quantity) || quantity < 1 || quantity > 7 || (quantity > 1 && !allowRepeatedBlankName)) { error = "invalid_body"; return; }
      if (qrCode && s.managedAnimals.some(a => a.qrCode === qrCode)) { error = "id_or_qr_exists"; return; }
      if (!allowRepeatedBlankName && (s.managedAnimals.some(a => a.id.toLowerCase() === id.toLowerCase()) || (s.retiredAnimalIds || []).some(x => x.toLowerCase() === id.toLowerCase()))) { error = "id_or_qr_exists"; return; }
      const internalId = allowRepeatedBlankName && s.managedAnimals.some(a => a.id.toLowerCase() === id.toLowerCase())
        ? `${id}-${s.managedAnimals.filter(a => a.id === id || a.id.startsWith(`${id}-`)).length + 1}`
        : id;
      const mayAssignOwner = manager || canReceiveAnimalOps(user.roles);
      const owner = s.users.find(u => u.id === (mayAssignOwner ? b.ownerUserId : user.id));
      if (!owner) { error = "invalid_owner"; return; }
      const base: ManagedAnimal = { id: internalId, displayName: allowRepeatedBlankName ? id : undefined, qrCode: qrCode || undefined, gender: "male", strain: String(b.strain).trim(), genotype: "未知", sireId: "—", sireGenotype: "—", damId: "—", damGenotype: "—", birthDate: "", entryType:String(b.entryType||"blank"),entryTypeOther:String(b.entryTypeOther||"").trim().slice(0,200),housingType:b.housingType||"adult_blank", ageWeeks: b.ageDays!==undefined?Number(b.ageDays)/7:Number(b.ageWeeks||0), ageDays:b.ageDays!==undefined?Number(b.ageDays):undefined, cageLocation: number, status: "active", strainType: "public", generation: 1, weaningStatus: b.housingType==="pup"?"not_weaned":"weaned", genotypeStatus: "unidentified", purpose: b.housingType==="immunity"||b.entryType==="immune_surgery"?"immunity":b.housingType==="signal_headpiece"?"signal_processing":"blank", lifecycleStatus: "entered", registrationStatus: "awaiting_experiment", registeredAt: now, cageEntryAt: String(b.entryDate), claimantUserId: owner.id, claimantName: owner.name, cageLabelNote: String(b.note || "") };
      const taken = new Set(s.managedAnimals.map(a => a.id));
      enrolled = Array.from({length: quantity}, (_, index) => {
        let nextId = index === 0 ? internalId : `${internalId}-${index + 1}`;
        let suffix = index + 1;
        while (taken.has(nextId)) nextId = `${internalId}-${++suffix}`;
        taken.add(nextId);
        return {...base, id: nextId, qrCode: index === 0 ? base.qrCode : undefined};
      });
      animal = enrolled[0];
    } else {
      if (!animal) { error = "not_found"; return; }
      const assigned = animal.technicianUserId === user.id || s.animalOpTasks?.some(t => t.assigneeUserId === user.id && t.status === "scheduled" && t.animalIds.includes(id));
      if (!manager && animal.claimantUserId !== user.id && !(action === "surgery" && assigned) && !((action === "exit" || action === "transfer" || (action === "edit" && ["entryType", "displayName", "cageEntryAt"].includes(b.field))) && canReceiveAnimalOps(user.roles))) { error = "forbidden"; return; }
      if (animal.exitedAt || animal.deathAt) { error = "animal_exited"; return; }
      const manualSurgeryExit=action==="exit"&&Boolean(animal.surgeryCompletedAt)&&(animal.entryType==="blank"||(!animal.entryType&&animal.purpose==="blank"));
      if (!manualSurgeryExit && action === "exit" && (animal.animalLock || openOperationForAnimal(s, id))) { error = "animal_locked"; return; }
    }
    if(action === "edit") {
      const field=String(b.field||"");const value=String(b.value??"").trim();
      if(!["qrCode","displayName","ownerUserId","strain","cageEntryAt","cageLabelNote","entryType"].includes(field)){error="invalid_body";return;}
      if(field==="ownerUserId"&&!manager){error="forbidden";return;}
      // 空白鼠可在开始操作后补绑二维码；其余关键字段仍须先闭环。
      if(!["cageLabelNote","qrCode","entryType","displayName","cageEntryAt","ownerUserId"].includes(field)&&(animal!.animalLock||openOperationForAnimal(s,id))){error="animal_locked";return;}
      const beforeOwner = s.users.find(u=>u.id===animal!.claimantUserId);
      const before = field === "ownerUserId" ? (beforeOwner ? `${beforeOwner.name}（${beforeOwner.email}）` : animal!.claimantName || "未分配") : String(animal![field as keyof ManagedAnimal] ?? "未填写");
      const fieldLabel: Record<string, string> = { qrCode: "二维码编号", displayName: "小鼠名", ownerUserId: "所属人", strain: "品系", cageEntryAt: "进入日期", cageLabelNote: "备注", entryType: "进入类型" };
      if(field==="qrCode"){
        if(!value||value.length>2048){error="invalid_body";return;}
        if(s.managedAnimals.some(a=>a.id!==id&&a.qrCode===value)){error="id_or_qr_exists";return;}
        animal!.qrCode=value;
      }else if(field==="entryType"){
        if(!["electrode","electrode_young","immune_surgery","blank","other"].includes(value)){error="invalid_body";return;}
        const other=String(b.entryTypeOther||"").trim().slice(0,200);if(value==="other"&&!other){error="entry_type_other_required";return;}
        animal!.entryType=value;animal!.entryTypeOther=value==="other"?other:undefined;
        animal!.purpose=value==="immune_surgery"?"immunity":value==="electrode"||value==="electrode_young"?"signal_processing":value==="blank"?"blank":animal!.purpose;
      }else if(field==="ownerUserId"){
        const person=s.users.find(u=>u.id===value);if(!person){error="invalid_owner";return;}
        animal!.claimantUserId=person.id;animal!.claimantName=person.name;
        for (const op of s.experimentOperations || []) if (op.animalId === animal!.id && (op.status === "open" || op.status === "tech_submitted")) { op.studentUserId=person.id; op.studentName=person.name; }
      }else if(field==="cageEntryAt"){
        if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||Number.isNaN(Date.parse(value))){error="invalid_body";return;}animal!.cageEntryAt=value;
      }else if(field==="displayName"){
        if(!value||value.length>64){error="invalid_body";return;}animal!.displayName=value;
      }else if(field==="strain"){
        if(!value||value.length>200){error="invalid_body";return;}animal!.strain=value;
      }else animal!.cageLabelNote=value.slice(0,4000);
      const afterOwner = s.users.find(u=>u.id===animal!.claimantUserId);
      const after = field === "ownerUserId" ? (afterOwner ? `${afterOwner.name}（${afterOwner.email}）` : animal!.claimantName || "未分配") : String(animal![field as keyof ManagedAnimal] ?? "未填写");
      auditDetails = `编辑：${animal!.displayName || animal!.id}，${fieldLabel[field]}“${before}” → “${after}”`;
    }
    const from = animal!.cageLocation;
    if (action === "enroll" || action === "transfer") {
      const targetRack=buildCageLayout(s.cages).find(r=>r.rows.some(row=>row.cells.some(c=>c.number===number)));
      const target=targetRack?.rows.flatMap(r=>r.cells).find(c=>c.number===number);
      if(!targetRack || !target){error="invalid_cage";return;}
      let cage = s.cages.find(c => c.id === target.cageId);
      const residents=s.managedAnimals.filter(a=>a.id!==id&&!a.exitedAt&&!a.deathAt&&a.status!=="deceased"&&((!!cage&&a.cageId===cage.id)||a.cageLocation===number));
      const entering=action==="enroll" ? enrolled : [animal!];
      const occupancyError=housingError([...residents,...entering]);if(occupancyError){error=occupancyError;return;}
      if (!cage) { cage = { id: "c-" + number.toLowerCase(), number, rack: targetRack.rack, strain: animal!.strain, cageType: "standard", capacity: 5, occupied: 0, status: "vacant" }; s.cages.push(cage); }
      cage.capacity=[...residents,...entering].some(a=>a.housingType==="signal_headpiece")?1:[...residents,...entering].some(a=>a.housingType==="pup"||a.housingType==="dam")?7:5;
      animal!.cageId = cage.id; animal!.cageLocation = number;
      if (action === "enroll") { for(const item of entering){item.cageId=cage.id;item.cageLocation=number;} s.managedAnimals.unshift(...entering); }
    }
    if (action === "exit") { animal!.exitedAt = now; animal!.fastingStartedAt = undefined; animal!.waterDeprivationStartedAt = undefined; animal!.exitReason = reason; animal!.cageId = undefined; animal!.cageLocation = "已退出"; auditDetails = `退出笼位：${animal!.displayName || animal!.id}，${from} → 已退出；原因：${reason}`; }
    if (action === "notes") animal!.cageLabelNote = String(b.note || "").slice(0, 4000);
    if (action === "surgery") {
      const images = Array.isArray(b.imageUrls) ? b.imageUrls.filter((x: unknown) => typeof x === "string" && x.startsWith("/uploads/experiments/")) : [];
      if (!String(b.location || "").trim() || !images.length) { error = "surgery_location_and_photo_required"; return; }
      animal!.surgeryLocation = String(b.location).trim(); animal!.surgeryImageUrls = images; animal!.surgeryCompletedAt = now; animal!.implantAt = animal!.implantAt || now;
    }
    if (action === "enroll") auditDetails = `录入小鼠：${animal!.displayName || animal!.id}，进入笼位 ${animal!.cageLocation}${enrolled.length > 1 ? `；共 ${enrolled.length} 只` : ""}`;
    if (action === "transfer") auditDetails = `转移笼位：${animal!.displayName || animal!.id}，${from} → ${animal!.cageLocation}；原因：${reason}`;
    if (action === "notes") auditDetails = `更新术后备注：${animal!.displayName || animal!.id}`;
    if (action === "surgery") auditDetails = `记录手术信息：${animal!.displayName || animal!.id}，位置：${animal!.surgeryLocation}`;
    for (const cage of s.cages) { cage.occupied = s.managedAnimals.filter(a => a.cageId === cage.id && !a.exitedAt && !a.deathAt && a.status !== "deceased").length; }
    appendLifecycleTrace(s, {animalId: id, timestamp: now, action: "cage_" + action, userId: user.id, userName: user.name, details: auditDetails});
    if (["enroll", "exit", "transfer"].includes(action)) {
      const recipients = cageChangeRecipientIds(s, animal!.claimantUserId);
      pushNotificationToUsers(s, [...new Set(recipients)], {title: "笼位变动", titleEn: "Cage change", message: `${user.name}：${auditDetails}`, messageEn: `${id}: ${action}${reason ? `; reason: ${reason}` : ""}`, link: "/animals/managed", animalId: id});
    }
    result = { ...animal! };
  });
  if (error) return jsonError(error, error === "forbidden" ? 403 : 409);
  if (result) await appendAuditLog({ userId: user.id, userName: user.name, action: `cage_${action}`, entityType: "animal", entityId: result.id, details: auditDetails });
  return jsonOk({animal: result, created: action === "enroll"});
}
