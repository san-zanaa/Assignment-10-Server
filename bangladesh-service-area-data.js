const dhakaZones = [
  { name: 'Mirpur', areas: ['Mirpur 1–2', 'Mirpur 6–14', 'Pallabi', 'Kazipara', 'Shewrapara', 'Rupnagar'] },
  { name: 'Uttara', areas: ['Uttara Sector 1–14', 'Abdullahpur', 'Dakshinkhan', 'Airport Area'] },
  { name: 'Dhanmondi & Mohammadpur', areas: ['Dhanmondi', 'Mohammadpur', 'Adabor', 'Lalmatia', 'Shyamoli'] },
  { name: 'Gulshan & Banani', areas: ['Gulshan 1–2', 'Banani', 'Baridhara', 'Niketan', 'Mohakhali'] },
  { name: 'Badda', areas: ['Badda', 'Merul Badda', 'Aftabnagar', 'Rampura', 'Hatirjheel'] },
  { name: 'Tejgaon & Farmgate', areas: ['Tejgaon', 'Farmgate', 'Karwan Bazar', 'Nakhalpara', 'Mohakhali DOHS'] },
  { name: 'Old Dhaka & Central', areas: ['Motijheel', 'Paltan', 'Kakrail', 'Wari', 'Sutrapur', 'Bangshal', 'Lalbagh'] },
  { name: 'Khilgaon & Bashundhara', areas: ['Khilgaon', 'Basabo', 'Malibagh', 'Bashundhara R/A', 'Vatara', 'Nadda'] },
];

export function proposedBangladeshServiceAreas() {
  const records = [{ seedKey: 'bd:city:dhaka', kind: 'city', name: 'Dhaka', parentSeedKey: null, active: false }];
  for (const [zoneIndex, zone] of dhakaZones.entries()) {
    const zoneSeedKey = `bd:dhaka:zone:${zoneIndex + 1}`;
    records.push({ seedKey: zoneSeedKey, kind: 'zone', name: zone.name, parentSeedKey: 'bd:city:dhaka', active: false });
    for (const [areaIndex, name] of zone.areas.entries()) {
      records.push({
        seedKey: `${zoneSeedKey}:area:${areaIndex + 1}`,
        kind: 'area',
        name,
        parentSeedKey: zoneSeedKey,
        active: false,
      });
    }
  }
  for (const [index, name] of ['Chattogram', 'Sylhet', 'Rajshahi', 'Khulna', 'Gazipur', 'Narayanganj'].entries()) {
    records.push({ seedKey: `bd:future-city:${index + 1}`, kind: 'city', name, parentSeedKey: null, active: false });
  }
  return records;
}
